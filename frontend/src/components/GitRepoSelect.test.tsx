import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@/test/query';
import type { GitProvider, GitRepo } from '@/services/gitProvider';
import { GitRepoSelect } from './GitRepoSelect';
import { ApiError } from '@/services/api';
import { REPOSITORIES_STALE_MS } from '@/lib/gitRepositoryQueries';

vi.mock('./GitConnectButton', () => ({
  GitConnectButton: ({
    provider,
    instance,
    beforeConnect,
  }: {
    provider: string;
    instance?: string;
    beforeConnect?: () => void;
  }) => (
    <button data-instance={instance} onClick={beforeConnect}>
      Reauthorize {provider}
    </button>
  ),
}));

const listRepos = vi.hoisted(() => vi.fn());
const searchRepos = vi.hoisted(() => vi.fn());
const listReposPage = vi.hoisted(() => vi.fn());
const listAppRepos = vi.hoisted(() => vi.fn());

vi.mock('@/services/gitProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/gitProvider')>();
  return {
    ...actual,
    githubAppService: {
      ...actual.githubAppService,
      listRepos: listAppRepos,
      discoverRepos: (...args: unknown[]) => listAppRepos(...args),
    },
    getGitProviderService: (provider: GitProvider) => {
      const service = actual.getGitProviderService(provider);
      // Only mock searchRepos and listReposPage where the real service offers
      // them, so the tests also cover which providers search or page.
      return {
        ...service,
        listRepos,
        discoverRepos: async (cursor: string | null, search: string, options: unknown) => {
          if (service.searchRepos && search) return searchRepos(search, options);
          if (!service.listReposPage) return listRepos(options);
          const page = await listReposPage(cursor === null ? 1 : Number(cursor), options);
          return Array.isArray(page)
            ? page
            : {
                repos: page.repos,
                nextCursor: page.nextPage === null ? null : String(page.nextPage),
              };
        },
        ...(service.searchRepos ? { searchRepos } : {}),
        ...(service.listReposPage ? { listReposPage } : {}),
      };
    },
  };
});

const repo = (id: number, fullName: string): GitRepo => ({
  id,
  name: fullName.split('/').at(-1) ?? fullName,
  fullName,
  private: true,
  defaultBranch: 'main',
});

const recent = repo(1, 'org/squad/recent-app');
const deep = repo(2, 'org/shared/emu/utilities/steering-docs');

const ARN = 'arn:aws:codecommit:eu-west-1:123456789012:payments-api';

beforeEach(() => {
  vi.useFakeTimers();
  listRepos.mockReset();
  searchRepos.mockReset();
  listReposPage.mockReset();
  listAppRepos.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

// Render and settle the initial listRepos fetch.
const renderPicker = async (
  provider: GitProvider,
  onChange = vi.fn(),
  beforeConnect?: () => void,
) => {
  render(
    <GitRepoSelect
      provider={provider}
      multiple
      value={[]}
      onChange={onChange}
      beforeConnect={beforeConnect}
    />,
  );
  await act(async () => {});
  return onChange;
};

const typeSearch = async (value: string) => {
  fireEvent.change(screen.getByPlaceholderText('Search repositories...'), {
    target: { value },
  });
  // Run past the debounce and settle any search request it starts.
  await act(() => vi.advanceTimersByTimeAsync(1000));
};

describe('GitRepoSelect cached discovery', () => {
  it('keeps every loaded page when the picker remounts', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockResolvedValueOnce({ repos: [deep], nextPage: null });
    const first = render(
      <GitRepoSelect provider="github" multiple value={[]} onChange={vi.fn()} />,
    );
    await act(async () => {});
    first.unmount();
    vi.setSystemTime(Date.now() + 2 * 60_000);
    render(<GitRepoSelect provider="github" multiple value={[deep.fullName]} onChange={vi.fn()} />);

    expect(screen.getByRole('checkbox', { name: /steering-docs/ })).toBeChecked();
    expect(screen.queryByRole('status', { name: 'Loading repositories' })).toBeNull();
    await act(async () => {});
    expect(listReposPage).toHaveBeenCalledTimes(2);
  });

  it('refreshes without hiding the list, clearing search or losing a selection', async () => {
    let finish: (rows: GitRepo[]) => void = () => {};
    listRepos.mockResolvedValueOnce([recent]).mockReturnValueOnce(
      new Promise<GitRepo[]>((resolve) => {
        finish = resolve;
      }),
    );
    render(
      <GitRepoSelect provider="bitbucket" multiple value={[recent.fullName]} onChange={vi.fn()} />,
    );
    await act(async () => {});
    await typeSearch('org');
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Refresh repositories' })),
    );

    expect(screen.getByRole('checkbox', { name: /recent-app/ })).toBeChecked();
    expect(screen.getByPlaceholderText('Search repositories...')).toHaveValue('org');
    expect(screen.queryByRole('status', { name: 'Loading repositories' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh repositories' })).toBeDisabled();
    await act(async () => finish([recent, deep]));
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Refresh repositories' })).toBeEnabled();
    expect(listRepos).toHaveBeenCalledTimes(2);
  });

  it('revalidates an expired list in the background when returning', async () => {
    listRepos.mockResolvedValue([recent]);
    const first = render(<GitRepoSelect provider="bitbucket" value="" onChange={vi.fn()} />);
    await act(async () => {});
    first.unmount();
    vi.setSystemTime(Date.now() + REPOSITORIES_STALE_MS + 1);
    listRepos.mockResolvedValue([recent, deep]);
    render(<GitRepoSelect provider="bitbucket" value="" onChange={vi.fn()} />);
    expect(screen.getByTitle(recent.fullName)).toBeVisible();
    await act(async () => {});
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
    expect(listRepos).toHaveBeenCalledTimes(2);
  });

  it('cancels an unfinished page on leaving and resumes from that page on return', async () => {
    let oldPage: (value: unknown) => void = () => {};
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          oldPage = resolve;
        }),
      )
      .mockResolvedValueOnce({ repos: [deep], nextPage: null });
    const first = render(<GitRepoSelect provider="github" value="" onChange={vi.fn()} />);
    await act(async () => {});
    const signal = listReposPage.mock.calls[1][1].signal as AbortSignal;
    first.unmount();
    expect(signal.aborted).toBe(true);
    render(<GitRepoSelect provider="github" value="" onChange={vi.fn()} />);
    await act(async () => {});
    await act(async () => oldPage({ repos: [repo(99, 'old/result')], nextPage: null }));
    expect(listReposPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 2]);
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
    expect(screen.queryByTitle('old/result')).toBeNull();
  });

  it('keeps GitLab host lists separate', async () => {
    listRepos.mockResolvedValueOnce([recent]).mockResolvedValueOnce([deep]);
    const first = render(
      <GitRepoSelect provider="gitlab" instance="git.one.example" value="" onChange={vi.fn()} />,
    );
    await act(async () => {});
    first.unmount();
    render(
      <GitRepoSelect provider="gitlab" instance="git.two.example" value="" onChange={vi.fn()} />,
    );
    expect(screen.queryByTitle(recent.fullName)).toBeNull();
    await act(async () => {});
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
    expect(listRepos).toHaveBeenCalledTimes(2);
  });

  it('keeps provider and GitHub App results separate', async () => {
    const app = vi
      .spyOn((await import('@/services/gitProvider')).githubAppService, 'listRepos')
      .mockResolvedValue([repo(3, 'app/installed')]);
    listRepos.mockResolvedValue([recent]);
    const first = render(<GitRepoSelect provider="bitbucket" value="" onChange={vi.fn()} />);
    await act(async () => {});
    first.unmount();
    const second = render(
      <GitRepoSelect provider="github" repoSource="github-app" value="" onChange={vi.fn()} />,
    );
    await act(async () => {});
    expect(screen.queryByTitle(recent.fullName)).toBeNull();
    expect(screen.getByTitle('app/installed')).toBeVisible();
    second.unmount();
    listReposPage.mockResolvedValue({ repos: [deep], nextPage: null });
    render(<GitRepoSelect provider="github" value="" onChange={vi.fn()} />);
    expect(screen.queryByTitle('app/installed')).toBeNull();
    await act(async () => {});
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
    app.mockRestore();
  });

  it('retains search discoveries across navigation and refreshes them on demand', async () => {
    listRepos.mockResolvedValue([recent]);
    searchRepos.mockResolvedValue([deep]);
    const first = render(
      <GitRepoSelect provider="gitlab" multiple value={[]} onChange={vi.fn()} />,
    );
    await act(async () => {});
    await typeSearch('steering');
    first.unmount();
    const onChange = vi.fn();
    render(
      <GitRepoSelect provider="gitlab" multiple value={[deep.fullName]} onChange={onChange} />,
    );
    await act(async () => {});
    expect(screen.getByRole('checkbox', { name: /steering-docs/ })).toBeChecked();
    fireEvent.click(screen.getByTitle(recent.fullName));
    expect(onChange).toHaveBeenCalledWith([deep, recent]);
    await typeSearch('steering');
    expect(searchRepos).toHaveBeenCalledTimes(1);
    searchRepos.mockResolvedValue([]);
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Refresh repositories' })),
    );
    expect(searchRepos).toHaveBeenCalledTimes(2);
    expect(screen.queryByTitle(deep.fullName)).toBeNull();
  });

  it('drops old GitLab search discoveries when refreshing the unfiltered catalog', async () => {
    listRepos.mockResolvedValue([recent]);
    searchRepos.mockResolvedValue([deep]);
    await renderPicker('gitlab');
    await typeSearch('steering');
    // Refresh immediately after clearing, before the server-search debounce.
    fireEvent.change(screen.getByPlaceholderText('Search repositories...'), {
      target: { value: '' },
    });
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Refresh repositories' })),
    );
    expect(screen.queryByTitle(deep.fullName)).toBeNull();
  });

  it('retries incomplete pagination through refresh without looping after a failure', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockRejectedValueOnce(new Error('Rate limited'));
    await renderPicker('github');
    expect(listReposPage).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent('Retry to continue');
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockResolvedValueOnce({ repos: [deep], nextPage: null });
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Refresh repositories' })),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
  });

  it('shows a revoked connection after refresh instead of its cached repositories', async () => {
    listRepos.mockResolvedValueOnce([recent]);
    const onAuthorizationRequired = vi.fn();
    render(
      <GitRepoSelect
        provider="bitbucket"
        value=""
        onChange={vi.fn()}
        onAuthorizationRequired={onAuthorizationRequired}
        beforeConnect={vi.fn()}
      />,
    );
    await act(async () => {});
    listRepos.mockRejectedValueOnce(new ApiError(401, 'Reconnect Bitbucket', { reconnect: true }));
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Refresh repositories' })),
    );
    expect(screen.queryByTitle(recent.fullName)).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Reconnect Bitbucket');
    expect(onAuthorizationRequired).toHaveBeenLastCalledWith(true);
  });
});

describe('GitRepoSelect server-side search', () => {
  it.each([401, 403])(
    'routes a wizard %s error to the provider step and clears it after a successful retry',
    async (status) => {
      listRepos
        .mockRejectedValueOnce(new ApiError(status, 'Connection needs attention'))
        .mockResolvedValueOnce([recent]);
      const review = vi.fn();
      const authorizationRequired = vi.fn();
      render(
        <GitRepoSelect
          provider="bitbucket"
          value={[]}
          multiple
          onChange={vi.fn()}
          onReviewConnection={review}
          onAuthorizationRequired={authorizationRequired}
        />,
      );
      await act(async () => {});
      expect(authorizationRequired).toHaveBeenLastCalledWith(true);
      expect(screen.queryByRole('button', { name: /Reauthorize/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Review connection' }));
      expect(review).toHaveBeenCalledOnce();
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Retry loading repositories' })),
      );
      expect(authorizationRequired).toHaveBeenLastCalledWith(false);
      expect(screen.getByTitle(recent.fullName)).toBeInTheDocument();
    },
  );

  it('offers reauthorization for a Bitbucket 401 and can retry repository discovery', async () => {
    listRepos
      .mockRejectedValueOnce(
        new ApiError(401, 'Reconnect Bitbucket', {
          providerMessage: 'Token expired',
          reconnect: true,
        }),
      )
      .mockResolvedValueOnce([recent]);
    await renderPicker('bitbucket', vi.fn(), vi.fn());
    expect(screen.getByRole('alert')).toHaveTextContent('Token expired');
    expect(screen.getByRole('button', { name: 'Reauthorize bitbucket' })).toBeInTheDocument();
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading repositories' })),
    );
    expect(screen.getByTitle(recent.fullName)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(listRepos).toHaveBeenCalledTimes(2);
  });

  it.each(['github', 'gitlab', 'bitbucket', 'azure-devops'] as const)(
    'preserves the return destination when reauthorizing %s',
    async (provider) => {
      const denied = new ApiError(401, 'Authorization expired', { reconnect: true });
      listRepos.mockRejectedValue(denied);
      listReposPage.mockRejectedValue(denied);
      const beforeConnect = vi.fn();
      render(
        <GitRepoSelect
          provider={provider}
          instance={provider === 'gitlab' ? 'gitlab.example.com' : undefined}
          value=""
          onChange={vi.fn()}
          beforeConnect={beforeConnect}
        />,
      );
      await act(async () => {});
      const button = screen.getByRole('button', { name: `Reauthorize ${provider}` });
      if (provider === 'gitlab')
        expect(button).toHaveAttribute('data-instance', 'gitlab.example.com');
      fireEvent.click(button);
      expect(beforeConnect).toHaveBeenCalledOnce();
    },
  );

  it('does not start OAuth without a return destination', async () => {
    listRepos.mockRejectedValue(new ApiError(401, 'Authorization expired', { reconnect: true }));
    await renderPicker('bitbucket');
    expect(screen.queryByRole('button', { name: /Reauthorize/ })).toBeNull();
  });

  it('does not offer personal OAuth for CodeCommit failures', async () => {
    listRepos.mockRejectedValue(new ApiError(403, 'Access denied', { reconnect: true }));
    await renderPicker('codecommit', vi.fn(), vi.fn());
    expect(screen.queryByRole('button', { name: /Reauthorize/ })).toBeNull();
  });

  it('does not offer personal OAuth for GitHub App failures', async () => {
    listAppRepos.mockRejectedValue(
      new ApiError(401, 'App installation unavailable', { reconnect: true }),
    );
    render(
      <GitRepoSelect
        provider="github"
        repoSource="github-app"
        value=""
        onChange={vi.fn()}
        beforeConnect={vi.fn()}
      />,
    );
    await act(async () => {});
    expect(screen.getByRole('alert')).toHaveTextContent('App installation unavailable');
    expect(screen.queryByRole('button', { name: /Reauthorize/ })).toBeNull();
  });

  it('does not offer reauthorization for a Bitbucket 410', async () => {
    listRepos.mockRejectedValueOnce(new ApiError(410, 'Endpoint unavailable'));
    await renderPicker('bitbucket');
    expect(screen.getByRole('alert')).toHaveTextContent('Endpoint unavailable');
    expect(screen.queryByRole('button', { name: /Reauthorize/ })).toBeNull();
  });

  it.each([
    { status: 400, reconnect: true },
    { status: 403, reconnect: false },
  ])('honors the explicit reconnect hint over HTTP status: %j', async ({ status, reconnect }) => {
    listRepos.mockRejectedValueOnce(
      new ApiError(status, 'Repository access failed', { reconnect }),
    );
    const onAuthorizationRequired = vi.fn();
    render(
      <GitRepoSelect
        provider="bitbucket"
        multiple
        value={[]}
        onChange={vi.fn()}
        onAuthorizationRequired={onAuthorizationRequired}
        beforeConnect={vi.fn()}
      />,
    );
    await act(async () => {});
    expect(onAuthorizationRequired).toHaveBeenLastCalledWith(reconnect);
    const reauthorize = screen.queryByRole('button', { name: /Reauthorize/ });
    if (reconnect) expect(reauthorize).toBeInTheDocument();
    else expect(reauthorize).toBeNull();
  });
  it('finds a GitLab project beyond the capped list and keeps it selectable', async () => {
    // The unfiltered list stops before the deep project; only search finds it.
    listRepos.mockResolvedValue([recent]);
    searchRepos.mockResolvedValue([deep]);
    const onChange = await renderPicker('gitlab');

    await typeSearch('emu steering');

    expect(searchRepos).toHaveBeenCalledWith('emu steering', { signal: expect.any(AbortSignal) });
    expect(screen.queryByTitle(recent.fullName)).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle(deep.fullName));
    expect(onChange).toHaveBeenCalledWith([deep]);
  });

  it('does not search GitLab for terms shorter than three characters', async () => {
    listRepos.mockResolvedValue([recent]);
    await renderPicker('gitlab');

    await typeSearch('re');

    expect(screen.getByTitle(recent.fullName)).toBeInTheDocument();
    expect(searchRepos).not.toHaveBeenCalled();
  });

  it('keeps filtering locally for providers without server-side search', async () => {
    listReposPage.mockResolvedValue({ repos: [recent, deep], nextPage: null });
    await renderPicker('github');

    await typeSearch('steering');

    expect(screen.queryByTitle(recent.fullName)).not.toBeInTheDocument();
    expect(screen.getByTitle(deep.fullName)).toBeInTheDocument();
    expect(listReposPage).toHaveBeenCalledTimes(1);
    expect(listRepos).not.toHaveBeenCalled();
    expect(searchRepos).not.toHaveBeenCalled();
  });
});

describe('GitRepoSelect, GitHub repositories page by page', () => {
  const older = repo(101, 'org/older-service');

  it('shows page 1 while page 2 loads, then finds a repository from page 2', async () => {
    let releasePage2: (value: unknown) => void = () => {};
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockReturnValueOnce(new Promise((resolve) => (releasePage2 = resolve)));
    const onChange = await renderPicker('github');

    expect(screen.getByTitle(recent.fullName)).toBeInTheDocument();
    expect(screen.getByText('Loading more repositories...')).toBeInTheDocument();

    // A repo updated while the pages are read comes back on page 2: listed once.
    await act(async () => releasePage2({ repos: [older, recent], nextPage: null }));
    await typeSearch('older');

    expect(listReposPage.mock.calls.map(([page]) => page)).toEqual([1, 2]);
    expect(screen.queryByText('Loading more repositories...')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle(older.fullName));
    expect(onChange).toHaveBeenCalledWith([older]);
    await typeSearch('');
    expect(screen.getAllByTitle(recent.fullName)).toHaveLength(1);
  });

  it('says more repositories are loading instead of "No matching repositories"', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockReturnValueOnce(new Promise(() => {}));
    await renderPicker('github');

    await typeSearch('older');

    expect(screen.getByRole('status')).toHaveTextContent('Loading more repositories...');
    expect(screen.queryByText('No matching repositories')).not.toBeInTheDocument();
  });

  it('clears the loading notice when the provider changes while a page is loading', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockReturnValueOnce(new Promise(() => {}));
    listRepos.mockResolvedValue([deep]);
    const { rerender } = render(
      <GitRepoSelect provider="github" multiple value={[]} onChange={() => {}} />,
    );
    await act(async () => {});
    expect(screen.getByText('Loading more repositories...')).toBeInTheDocument();

    rerender(<GitRepoSelect provider="gitlab" multiple value={[]} onChange={() => {}} />);
    await act(async () => {});

    expect(screen.getByTitle(deep.fullName)).toBeInTheDocument();
    expect(screen.queryByText('Loading more repositories...')).not.toBeInTheDocument();
  });

  it('lists the bare first page from a server that predates paging', async () => {
    listReposPage.mockResolvedValueOnce([recent]);
    await renderPicker('github');

    expect(screen.getByTitle(recent.fullName)).toBeInTheDocument();
    expect(listReposPage).toHaveBeenCalledTimes(1);
  });

  it('keeps the pages already read when a later page fails', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockRejectedValueOnce(new Error('API rate limit exceeded'));
    await renderPicker('github');
    await act(async () => {});

    expect(screen.getByTitle(recent.fullName)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Some repositories could not be loaded. Retry to continue.',
    );
  });

  it('shows the error when page 1 fails', async () => {
    listReposPage.mockRejectedValueOnce(new Error('GitHub not connected'));
    await renderPicker('github');

    expect(screen.getByText('GitHub not connected')).toBeInTheDocument();
  });

  it('stops at the page cap and says so', async () => {
    listReposPage.mockImplementation(async (page: number) => ({
      repos: [repo(page, `org/r${page}`)],
      nextPage: page + 1,
    }));
    await renderPicker('github');
    await act(async () => {});

    expect(listReposPage).toHaveBeenCalledTimes(10);
    expect(screen.getByText('More repositories are available.')).toBeInTheDocument();
  });

  it('lists the GitHub App repositories in one request, without paging', async () => {
    const appRepos = vi.spyOn(
      (await import('@/services/gitProvider')).githubAppService,
      'listRepos',
    );
    appRepos.mockResolvedValue([recent]);
    render(
      <GitRepoSelect
        provider="github"
        repoSource="github-app"
        multiple
        value={[]}
        onChange={() => {}}
      />,
    );
    await act(async () => {});

    expect(screen.getByTitle(recent.fullName)).toBeInTheDocument();
    expect(listReposPage).not.toHaveBeenCalled();
    appRepos.mockRestore();
  });
});

// Exercise the generic listRepos path: GitRepoSelect must drive CodeCommit the
// same way as GitLab/Bitbucket, with no CodeCommit-specific repo source.
describe('GitRepoSelect, CodeCommit via the generic path', () => {
  // These tests wait on the initial fetch with findBy*, which needs real timers.
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('lists repositories through the provider service and shows friendly names', async () => {
    listRepos.mockResolvedValue([
      {
        id: 1,
        name: 'payments-api',
        fullName: ARN,
        private: true,
        defaultBranch: 'main',
      },
    ]);
    render(<GitRepoSelect provider="codecommit" multiple value={[]} onChange={() => {}} />);

    // Fetched via the generic path (not a pre-fetched prop, not a codecommit route).
    expect(await screen.findByText('payments-api (eu-west-1)')).toBeInTheDocument();
    expect(listRepos).toHaveBeenCalledTimes(1);
  });

  it('shows the generic empty message plus the CodeCommit admin hint when the role sees nothing', async () => {
    listRepos.mockResolvedValue([]);
    render(<GitRepoSelect provider="codecommit" multiple value={[]} onChange={() => {}} />);

    expect(await screen.findByText('No repositories available')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Ask your AWS admin to grant the platform role access to the repositories you need.',
      ),
    ).toBeInTheDocument();
  });

  it('does not show the CodeCommit hint for other providers', async () => {
    listRepos.mockResolvedValue([]);
    render(<GitRepoSelect provider="gitlab" multiple value={[]} onChange={() => {}} />);

    expect(await screen.findByText('No repositories available')).toBeInTheDocument();
    expect(screen.queryByText(/Ask your AWS admin/)).not.toBeInTheDocument();
  });
});

describe('GitRepoSelect, one repository', () => {
  // The single mode shares the list with the multi mode, so one repository can
  // be searched for and the list says when it is cut, as for several.
  const renderSingle = async (provider: GitProvider, value = '', onChange = vi.fn()) => {
    render(<GitRepoSelect provider={provider} value={value} onChange={onChange} />);
    await act(async () => {});
    return onChange;
  };

  it('offers the repositories as radio buttons and marks the current one', async () => {
    listRepos.mockResolvedValue([recent, deep]);
    const onChange = await renderSingle('gitlab', recent.fullName);

    expect(screen.getByRole('radio', { name: /org\/squad\/recent-app/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /steering-docs/ })).not.toBeChecked();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    // The count belongs to a selection of several.
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /steering-docs/ }));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(deep);
  });

  it('marks nothing for a current repository the list does not hold', async () => {
    listRepos.mockResolvedValue([recent]);
    await renderSingle('gitlab', 'org/private/not-listed');

    expect(screen.getByRole('radio', { name: /recent-app/ })).not.toBeChecked();
  });

  it('finds a GitLab project beyond the capped list through the search', async () => {
    listRepos.mockResolvedValue([recent]);
    searchRepos.mockResolvedValue([deep]);
    const onChange = await renderSingle('gitlab');

    await typeSearch('steering');

    expect(searchRepos).toHaveBeenCalledWith('steering', { signal: expect.any(AbortSignal) });
    fireEvent.click(screen.getByRole('radio', { name: /steering-docs/ }));
    expect(onChange).toHaveBeenCalledWith(deep);
  });

  it('says when the list stops at the page cap', async () => {
    listReposPage.mockImplementation(async (page: number) => ({
      repos: [repo(page, `org/repo-${page}`)],
      nextPage: page + 1,
    }));
    await renderSingle('github');
    await act(() => vi.runAllTimersAsync());

    expect(
      screen.getByText(/More repositories are available/, {
        selector: '[role="status"]',
      }),
    ).toBeInTheDocument();
  });
});

describe('resumable repository discovery', () => {
  it('loads beyond the initial budget and preserves the selected row', async () => {
    listReposPage.mockImplementation(async (page: number) => ({
      repos: [repo(page, `org/r${page}`)],
      nextPage: page < 12 ? page + 1 : null,
    }));
    render(<GitRepoSelect provider="github" multiple value={['org/r1']} onChange={vi.fn()} />);
    await act(async () => {});
    expect(listReposPage).toHaveBeenCalledTimes(10);
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Load more repositories' })),
    );
    expect(screen.getByTitle('org/r12')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /^org\/r1🔒$/ })).toBeChecked();
    expect(listReposPage.mock.calls.map(([page]) => page)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });

  it('retries the failed continuation without fetching page one again', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockRejectedValueOnce(new Error('throttled'))
      .mockResolvedValueOnce({ repos: [], nextPage: 3 })
      .mockResolvedValueOnce({ repos: [deep, recent, deep], nextPage: null });
    await renderPicker('github');
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading more repositories' })),
    );
    expect(listReposPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 2, 3]);
    expect(screen.getAllByTitle(recent.fullName)).toHaveLength(1);
    expect(screen.getAllByTitle(deep.fullName)).toHaveLength(1);
  });

  it('keeps later-page throttling retryable without requiring reauthorization', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockRejectedValueOnce(new ApiError(429, 'Rate limited', { reconnect: false }))
      .mockResolvedValueOnce({ repos: [deep], nextPage: null });
    const onAuthorizationRequired = vi.fn();
    render(
      <GitRepoSelect
        provider="github"
        multiple
        value={[recent.fullName]}
        onChange={vi.fn()}
        onAuthorizationRequired={onAuthorizationRequired}
      />,
    );
    await act(async () => {});
    expect(screen.getByTitle(recent.fullName)).toBeVisible();
    expect(onAuthorizationRequired).toHaveBeenLastCalledWith(false);
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading more repositories' })),
    );
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
    expect(listReposPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 2]);
  });

  it('does not report an access failure when the initial CodeCommit pages are empty', async () => {
    listRepos.mockImplementation(async () => ({
      repos: [],
      nextCursor: String(listRepos.mock.calls.length + 1),
    }));
    await renderPicker('codecommit');
    expect(listRepos).toHaveBeenCalledTimes(10);
    expect(screen.queryByText(/Ask your AWS admin/)).toBeNull();
    expect(screen.getByText('No repositories found in the pages loaded so far.')).toBeVisible();
    listRepos.mockResolvedValueOnce({ repos: [repo(201, ARN)], nextCursor: null });
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Load more repositories' })),
    );
    expect(screen.getByTitle(ARN)).toBeVisible();
  });

  it('retains rows and stops automatically on a repeated cursor', async () => {
    listReposPage
      .mockResolvedValueOnce({ repos: [recent], nextPage: 2 })
      .mockResolvedValue({ repos: [deep], nextPage: 2 });
    await renderPicker('github');
    expect(listReposPage).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle(recent.fullName)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry loading more repositories' })).toBeEnabled();
  });

  it('ignores an old provider response and resets its search while in flight', async () => {
    let finish: (value: unknown) => void = () => {};
    listReposPage.mockResolvedValueOnce({ repos: [recent], nextPage: 2 }).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    listRepos.mockResolvedValue([deep]);
    const view = render(<GitRepoSelect provider="github" value="" onChange={vi.fn()} />);
    await act(async () => {});
    await typeSearch('recent');
    view.rerender(<GitRepoSelect provider="bitbucket" value="" onChange={vi.fn()} />);
    await act(async () => {});
    await act(async () => finish({ repos: [repo(7, 'old/stale')], nextPage: null }));
    expect(screen.getByPlaceholderText('Search repositories...')).toHaveValue('');
    expect(screen.queryByTitle('old/stale')).toBeNull();
    expect(screen.getByTitle(deep.fullName)).toBeVisible();
  });

  it('resumes GitLab search and discards a previous query response', async () => {
    listRepos.mockResolvedValue([recent]);
    let oldSearch: (value: unknown) => void = () => {};
    searchRepos
      .mockReturnValueOnce(
        new Promise((resolve) => {
          oldSearch = resolve;
        }),
      )
      .mockResolvedValueOnce({ repos: [deep], nextCursor: 'search-next' })
      .mockResolvedValueOnce({ repos: [repo(3, 'org/steering-extra')], nextCursor: null });
    await renderPicker('gitlab');
    await typeSearch('previous');
    await typeSearch('steering');
    await act(async () => oldSearch([repo(4, 'org/steering-stale')]));
    expect(screen.queryByTitle('org/steering-stale')).toBeNull();
    expect(screen.getByTitle('org/steering-extra')).toBeVisible();
    expect(searchRepos).toHaveBeenCalledTimes(3);
  });
});
