import { act, fireEvent, render, screen } from '@/test/query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, Link, RouterProvider } from 'react-router';
import { UnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { AgentSandboxingCard } from './AgentSandboxingCard';
import { ApiError } from '@/services/api';
import type { SandboxSettings, SandboxSettingsUpdate } from '@/services/agents';

const { getSettings, updateSandbox } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSandbox: vi.fn(),
}));
vi.mock('@/services/agents', () => ({ agentsService: { getSettings, updateSandbox } }));
vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    agentsSettingsQuery: () => ({ ...actual.agentsSettingsQuery(), queryFn: () => getSettings() }),
  };
});

const basic = {
  network: {
    allowedDomains: [],
    deniedDomains: [],
    strictAllowlist: false,
    allowAllUnixSockets: true,
  },
  filesystem: { disabled: true, allowWrite: [], denyRead: [], denyWrite: [] },
};
const restricted = { ...basic, network: { ...basic.network, deniedDomains: ['example.com'] } };
const reorderedBasic = {
  filesystem: { denyWrite: [], denyRead: [], allowWrite: [], disabled: true },
  network: {
    allowAllUnixSockets: true,
    strictAllowlist: false,
    deniedDomains: [],
    allowedDomains: [],
  },
};
let saved: SandboxSettings;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  saved = {
    revision: 4,
    enabled: true,
    applied: { version: 2, settings: basic, appliedAt: '2026-10-29', appliedBy: 'admin' },
    draft: basic,
    defaultSettings: basic,
  };
  getSettings.mockImplementation(async () => ({
    sandbox: structuredClone(saved),
    bedrockRegion: 'eu-central-1',
  }));
  updateSandbox.mockImplementation(async (update: SandboxSettingsUpdate) => {
    expect(update.expectedRevision).toBe(saved.revision);
    saved.revision += 1;
    if (update.action === 'toggle') {
      saved.enabled = update.enabled;
      if (update.enabled && !saved.applied) {
        saved.applied = {
          version: saved.revision,
          settings: basic,
          appliedAt: '2026-10-29',
          appliedBy: 'admin',
        };
        saved.draft ??= basic;
      }
    } else {
      saved.draft = JSON.parse(update.config);
      if (update.action === 'apply') {
        saved.applied = {
          version: saved.revision,
          settings: saved.draft!,
          appliedAt: '2026-10-29',
          appliedBy: 'admin',
        };
      }
    }
    return structuredClone(saved);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const JSON_EDITOR = 'Sandbox configuration · JSON';
const jsonEditor = () => screen.getByRole('textbox', { name: JSON_EDITOR }) as HTMLTextAreaElement;
// The expert editor is one click away; most tests work in it.
const openJson = async () => {
  if (!screen.queryByRole('textbox', { name: JSON_EDITOR })) {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit JSON' }));
    });
  }
};
const show = async () => {
  await act(async () => {
    render(<AgentSandboxingCard />);
  });
  await openJson();
};
const edit = (value: string) => {
  fireEvent.change(jsonEditor(), { target: { value } });
};
const field = (name: string) => screen.getByRole('textbox', { name });
const pauseTyping = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });
};
const click = async (role: 'button' | 'switch', name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole(role, { name }));
  });
};

describe('sandbox draft guard', () => {
  it('asks before the sub-tab switch drops an edit that is not saved yet', async () => {
    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: (
            <UnsavedChangesGuard>
              <Link to="/admin?tab=agents">General</Link>
              <AgentSandboxingCard />
            </UnsavedChangesGuard>
          ),
        },
      ],
      { initialEntries: ['/admin?tab=agents&subtab=sandboxing'] },
    );
    await act(async () => {
      render(<RouterProvider router={router} />);
    });
    await openJson();
    // Invalid JSON is never autosaved, so it is only in the editor.
    edit('{');
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'General' }));
    });
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
    await click('button', 'Keep editing');
    expect(router.state.location.search).toBe('?tab=agents&subtab=sandboxing');
    expect(jsonEditor()).toHaveValue('{');
  });
});

describe('sandbox JSON settings', () => {
  it.each([null, restricted])(
    'enables the starter in one click without applying a draft: %j',
    async (draft) => {
      saved.applied = null;
      saved.draft = draft;
      saved.enabled = false;
      await show();
      expect(JSON.parse(jsonEditor().value)).toEqual(draft ?? basic);
      expect(screen.getByText('Beta')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: 'Enable sandboxing for new runs' })).toBeEnabled();
      if (!draft) {
        expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
      }
      await pauseTyping();
      expect(updateSandbox).not.toHaveBeenCalled();
      await click('switch', 'Enable sandboxing for new runs');
      expect(updateSandbox).toHaveBeenCalledExactlyOnceWith({
        action: 'toggle',
        enabled: true,
        expectedRevision: 4,
      });
      expect(saved.enabled).toBe(true);
      expect(saved.applied).toMatchObject({ settings: basic });
      expect(saved.draft).toEqual(draft ?? basic);
      if (!draft) {
        expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
      }
    },
  );

  it('enables Apply only for changed JSON, ignoring whitespace changes', async () => {
    await show();
    const apply = screen.getByRole('button', { name: 'Apply configuration' });
    expect(apply).toBeDisabled();
    edit(JSON.stringify(basic, null, 4));
    expect(apply).toBeDisabled();
    edit(JSON.stringify(restricted));
    expect(apply).toBeEnabled();
    edit('{');
    expect(apply).toBeDisabled();
    edit(JSON.stringify(basic));
    expect(apply).toBeDisabled();
  });

  it.each([false, true])(
    'ignores object key order when loading unchanged settings (applied: %s)',
    async (applied) => {
      if (!applied) {
        saved.applied = null;
        saved.enabled = false;
      }
      saved.draft = reorderedBasic;
      await show();
      expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
      expect(
        screen.getByRole('button', { name: applied ? 'Restore applied' : 'Restore starter' }),
      ).toBeDisabled();
      edit(JSON.stringify(basic));
      await pauseTyping();
      expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
      expect(updateSandbox).not.toHaveBeenCalled();
    },
  );

  it('disables Apply after the server returns the same config with reordered keys', async () => {
    await show();
    const reordered = {
      ...reorderedBasic,
      network: { ...reorderedBasic.network, deniedDomains: ['example.com'] },
    };
    updateSandbox.mockResolvedValueOnce({
      ...saved,
      revision: 5,
      draft: reordered,
      applied: { ...saved.applied, version: 5, settings: reordered },
    });
    edit(JSON.stringify(restricted));
    await click('button', 'Apply configuration');
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
    expect(screen.getByText('Applied configuration')).toBeInTheDocument();
    expect(jsonEditor()).toHaveValue(JSON.stringify(restricted));
    await pauseTyping();
    expect(updateSandbox).toHaveBeenCalledTimes(1);
  });

  it('can enable the starter with invalid unsaved edits and restore it afterwards', async () => {
    saved.applied = null;
    saved.draft = null;
    saved.enabled = false;
    await show();
    edit('{');
    await pauseTyping();
    expect(updateSandbox).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
    await click('switch', 'Enable sandboxing for new runs');
    expect(saved.applied).toMatchObject({ settings: basic });
    expect(saved.enabled).toBe(true);
    expect(jsonEditor()).toHaveValue('{');
    await click('button', 'Restore applied');
    expect(JSON.parse(jsonEditor().value)).toEqual(basic);
  });

  it('debounces valid drafts without applying or toggling them', async () => {
    await show();
    edit(JSON.stringify(restricted));
    expect(updateSandbox).not.toHaveBeenCalled();
    await pauseTyping();
    expect(updateSandbox).toHaveBeenCalledTimes(1);
    expect(saved.draft).toEqual(restricted);
    expect(saved.applied?.settings).toEqual(basic);
    expect(saved.enabled).toBe(true);
    expect(screen.getByText('Draft autosaved · not applied')).toBeInTheDocument();
    await pauseTyping();
    expect(updateSandbox).toHaveBeenCalledTimes(1);
  });

  it('never saves invalid JSON and allows toggling the existing applied config', async () => {
    await show();
    edit('{');
    await pauseTyping();
    expect(updateSandbox).not.toHaveBeenCalled();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
    await click('switch', 'Enable sandboxing for new runs');
    expect(saved.enabled).toBe(false);
    expect(saved.draft).toEqual(basic);
    expect(jsonEditor()).toHaveValue('{');
  });

  it('shows backend SRT errors without saving or repeatedly sending the same invalid edit', async () => {
    await show();
    updateSandbox.mockRejectedValueOnce(
      new ApiError(400, 'Invalid SRT configuration', {
        issues: [{ path: 'network.strictAllowList', message: 'Unknown SRT setting' }],
      }),
    );
    edit(JSON.stringify({ ...basic, network: { ...basic.network, strictAllowList: true } }));
    await pauseTyping();
    expect(screen.getByText('network.strictAllowList: Unknown SRT setting')).toBeInTheDocument();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
    await pauseTyping();
    expect(updateSandbox).toHaveBeenCalledTimes(1);
    expect(saved.draft).toEqual(basic);
    edit(JSON.stringify(restricted));
    await pauseTyping();
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeEnabled();
    expect(saved.draft).toEqual(restricted);
  });

  it('allows retrying Apply after a service error without marking valid JSON invalid', async () => {
    await show();
    updateSandbox.mockRejectedValueOnce(new ApiError(503, 'Service unavailable'));
    edit(JSON.stringify(restricted));
    await pauseTyping();
    expect(screen.getByRole('alert')).toHaveTextContent('Service unavailable');
    expect(jsonEditor()).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeEnabled();
    await click('button', 'Apply configuration');
    expect(saved.applied?.settings).toEqual(restricted);
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
  });

  it('Apply changes the policy without enabling it; Restore discards editor edits', async () => {
    saved.enabled = false;
    await show();
    edit(JSON.stringify(restricted));
    await click('button', 'Apply configuration');
    expect(saved.applied?.settings).toEqual(restricted);
    expect(saved.enabled).toBe(false);
    edit('{');
    await click('button', 'Restore applied');
    expect(JSON.parse(jsonEditor().value)).toEqual(restricted);
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
  });

  it('keeps newer typing when an older save returns and saves it using the new revision', async () => {
    await show();
    let finish!: (value: SandboxSettings) => void;
    updateSandbox.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    edit(JSON.stringify(restricted));
    await pauseTyping();
    const next = { ...restricted, network: { ...restricted.network, strictAllowlist: true } };
    edit(JSON.stringify(next));
    saved = { ...saved, revision: 5, draft: restricted };
    await act(async () => {
      finish(structuredClone(saved));
    });
    expect(jsonEditor()).toHaveValue(JSON.stringify(next));
    await pauseTyping();
    expect(saved.draft).toEqual(next);
    expect(saved.revision).toBe(6);
  });

  it('stops writes after a revision conflict and preserves edits until explicit reload', async () => {
    await show();
    updateSandbox.mockRejectedValue(new ApiError(409, 'Changed'));
    edit(JSON.stringify(restricted));
    await pauseTyping();
    expect(screen.getByRole('alert')).toHaveTextContent('Another administrator changed');
    expect(jsonEditor()).toHaveValue(JSON.stringify(restricted));
    expect(screen.getByRole('switch', { name: 'Enable sandboxing for new runs' })).toBeDisabled();
    await pauseTyping();
    expect(updateSandbox).toHaveBeenCalledTimes(1);
    await click('button', 'Reload settings');
    expect(jsonEditor()).toHaveValue(JSON.stringify(basic, null, 2));
  });

  it('does not overwrite edits with a late schema error for an older draft', async () => {
    await show();
    let reject!: (reason: Error) => void;
    updateSandbox.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    edit(JSON.stringify(restricted));
    await pauseTyping();
    edit('{');
    await act(async () => {
      reject(new ApiError(400, 'Old schema error'));
    });
    expect(screen.queryByText('Old schema error')).not.toBeInTheDocument();
    expect(jsonEditor()).toHaveValue('{');
  });
});

describe('network access help', () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => {
    vi.stubGlobal('navigator', { clipboard: { writeText } });
  });

  const openHelp = async () => {
    await click('button', 'Network access help');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  };

  it('keeps the harness examples collapsed and opens them without changing the policy', async () => {
    await show();
    const button = screen.getByRole('button', { name: 'Network access help' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('registry.npmjs.org')).not.toBeInTheDocument();
    await openHelp();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('registry.npmjs.org')).toBeVisible();
    await openHelp();
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(updateSandbox).not.toHaveBeenCalled();
  });

  it.each(['eu-central-1', 'us-west-2'])(
    'adds the four harness examples using %s to the allowed domains in one click each',
    async (bedrockRegion) => {
      getSettings.mockResolvedValueOnce({ sandbox: structuredClone(saved), bedrockRegion });
      await show();
      await openHelp();
      const examples = [
        [
          'Kiro',
          ['*.kiro.dev', 'q.us-east-1.amazonaws.com', 'codewhisperer.us-east-1.amazonaws.com'],
        ],
        [
          'Claude Code',
          [
            `bedrock-runtime.${bedrockRegion}.amazonaws.com`,
            `bedrock.${bedrockRegion}.amazonaws.com`,
          ],
        ],
        [
          'OpenCode',
          [
            `bedrock-runtime.${bedrockRegion}.amazonaws.com`,
            `bedrock.${bedrockRegion}.amazonaws.com`,
            'models.dev',
          ],
        ],
        ['Codex', [`bedrock-mantle.${bedrockRegion}.api.aws`]],
      ] as const;
      for (const [name, domains] of examples) {
        expect(
          screen.getByText(`"allowedDomains": ${JSON.stringify(domains, null, 2)}`, {
            exact: true,
            collapseWhitespace: false,
          }),
        ).toBeVisible();
        await click('button', `Add ${name} domains to the allowed list`);
        expect(
          screen.getByRole('button', { name: `Add ${name} domains to the allowed list` }),
        ).toBeDisabled();
      }
      expect(screen.getAllByRole('button', { name: /^Add .* to the allowed list$/ })).toHaveLength(
        4,
      );
      expect(screen.queryByRole('button', { name: /^Copy / })).not.toBeInTheDocument();
      // Shared Bedrock hosts are added once.
      expect(field('Allowed domains')).toHaveValue(
        [
          '*.kiro.dev',
          'q.us-east-1.amazonaws.com',
          'codewhisperer.us-east-1.amazonaws.com',
          `bedrock-runtime.${bedrockRegion}.amazonaws.com`,
          `bedrock.${bedrockRegion}.amazonaws.com`,
          'models.dev',
          `bedrock-mantle.${bedrockRegion}.api.aws`,
        ].join('\n'),
      );
      expect(screen.getByText('registry.npmjs.org')).toBeVisible();
      expect(screen.getByText('pypi.org')).toBeVisible();
      expect(screen.getByText('repo.maven.apache.org')).toBeVisible();
      expect(screen.getByText('docs.aws.amazon.com')).toBeVisible();
      expect(screen.getByText('api.github.com')).toBeVisible();
      expect(screen.getByText('aws-mcp.eu-central-1.api.aws')).toBeVisible();
      await pauseTyping();
      expect(updateSandbox).toHaveBeenCalledTimes(1);
      expect(saved.draft?.network).toMatchObject({
        allowedDomains: expect.arrayContaining([`bedrock-mantle.${bedrockRegion}.api.aws`]),
      });
      expect(saved.applied?.settings).toEqual(basic);
      expect(getSettings).toHaveBeenCalledTimes(1);
    },
  );

  it('adds the Bedrock gateway host as its own example when the deployment uses one', async () => {
    getSettings.mockResolvedValueOnce({
      sandbox: structuredClone(saved),
      bedrockRegion: 'eu-central-1',
      bedrockGatewayUrl: 'https://gateway.example.com/bedrock',
    });
    await show();
    await openHelp();
    await click('button', 'Add Claude Code with a gateway key domains to the allowed list');
    expect(field('Allowed domains')).toHaveValue('gateway.example.com');
    // IAM mode still calls Amazon Bedrock, so its example stays.
    await click('button', 'Add Claude Code domains to the allowed list');
    expect(field('Allowed domains')).toHaveValue(
      'gateway.example.com\nbedrock-runtime.eu-central-1.amazonaws.com\nbedrock.eu-central-1.amazonaws.com',
    );
    expect(screen.getAllByRole('button', { name: /^Add .* to the allowed list$/ })).toHaveLength(5);
  });

  it('keeps a region placeholder with an older backend instead of guessing a region', async () => {
    getSettings.mockResolvedValueOnce({ sandbox: structuredClone(saved) });
    await show();
    await openHelp();
    // A placeholder cannot be added to the list, so these examples are copied instead.
    await click('button', 'Add Kiro domains to the allowed list');
    expect(field('Allowed domains')).toHaveValue(
      '*.kiro.dev\nq.us-east-1.amazonaws.com\ncodewhisperer.us-east-1.amazonaws.com',
    );
    await click('button', 'Copy Codex allowedDomains');
    expect(writeText).toHaveBeenCalledWith(
      '"allowedDomains": [\n  "bedrock-mantle.<bedrock_region>.api.aws"\n]',
    );
    expect(screen.getByText(/with your inference region/)).toBeVisible();
  });

  it('reports a clipboard failure without changing unsaved edits', async () => {
    getSettings.mockResolvedValueOnce({ sandbox: structuredClone(saved) });
    writeText.mockRejectedValueOnce(new Error('Clipboard denied'));
    await show();
    edit('{');
    await openHelp();
    await click('button', 'Copy Codex allowedDomains');
    expect(
      screen.getByText('Copy unavailable. Select the example and copy it manually.'),
    ).toBeVisible();
    expect(jsonEditor()).toHaveValue('{');
    await pauseTyping();
    expect(updateSandbox).not.toHaveBeenCalled();
  });
});

describe('common settings (CF18)', () => {
  const render0 = async () => {
    await act(async () => {
      render(<AgentSandboxingCard />);
    });
  };

  it('keeps the JSON editor collapsed until Edit JSON is chosen, with its status on the row', async () => {
    saved.enabled = false;
    await render0();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: JSON_EDITOR })).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Edit JSON' });
    expect(toggle).toHaveAccessibleDescription('Applied configuration');
    await click('button', 'Edit JSON');
    expect(JSON.parse(jsonEditor().value)).toEqual(basic);
    expect(screen.getByRole('button', { name: 'Format JSON' })).toBeInTheDocument();
  });

  it('edits the three common network settings as fields and autosaves them as the draft', async () => {
    await render0();
    expect(
      screen.getByRole('switch', { name: 'Only allow the domains listed below' }),
    ).not.toBeChecked();
    await click('switch', 'Only allow the domains listed below');
    fireEvent.change(field('Allowed domains'), {
      target: { value: 'registry.npmjs.org\npypi.org\n' },
    });
    fireEvent.change(field('Denied domains'), { target: { value: 'example.com' } });
    await pauseTyping();
    expect(updateSandbox).toHaveBeenCalledTimes(1);
    expect(saved.draft).toEqual({
      ...basic,
      network: {
        ...basic.network,
        strictAllowlist: true,
        allowedDomains: ['registry.npmjs.org', 'pypi.org'],
        deniedDomains: ['example.com'],
      },
    });
    expect(saved.applied?.settings).toEqual(basic);
    expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeEnabled();
    // The expert editor shows the same configuration.
    await click('button', 'Edit JSON');
    expect(JSON.parse(jsonEditor().value).network.allowedDomains).toEqual([
      'registry.npmjs.org',
      'pypi.org',
    ]);
  });

  it('reflects JSON edits in the fields and locks them while the JSON is invalid', async () => {
    await show();
    edit(JSON.stringify(restricted));
    expect(field('Denied domains')).toHaveValue('example.com');
    edit('{');
    expect(field('Denied domains')).toBeDisabled();
    expect(
      screen.getByRole('switch', { name: 'Only allow the domains listed below' }),
    ).toBeDisabled();
    expect(screen.getByText('Fix the JSON to edit these fields.')).toBeInTheDocument();
    await pauseTyping();
    expect(updateSandbox).not.toHaveBeenCalled();
  });

  it('hides network restrictions while sandboxing is off', async () => {
    saved.enabled = false;
    await render0();
    expect(screen.queryByRole('heading', { name: 'Network restrictions' })).toBeNull();
    expect(
      screen.queryByRole('switch', { name: 'Only allow the domains listed below' }),
    ).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Denied domains' })).toBeNull();
    expect(
      screen.getByText('Turn on sandboxing to configure network restrictions.'),
    ).toBeInTheDocument();
    await click('switch', 'Enable sandboxing for new runs');
    expect(screen.getByRole('heading', { name: 'Network restrictions' })).toBeInTheDocument();
  });

  it('shows the allow list only when the strict switch is on or it already holds domains', async () => {
    await render0();
    expect(screen.queryByRole('textbox', { name: 'Allowed domains' })).toBeNull();
    expect(field('Denied domains')).toBeInTheDocument();
    await click('switch', 'Only allow the domains listed below');
    fireEvent.change(field('Allowed domains'), { target: { value: 'registry.npmjs.org' } });
    await click('switch', 'Only allow the domains listed below');
    // Configured domains never disappear when the switch goes off again.
    expect(field('Allowed domains')).toHaveValue('registry.npmjs.org');
    expect(screen.getByText('Kept for when the switch above is turned on.')).toBeInTheDocument();
  });

  it('says why Apply configuration is disabled', async () => {
    await show();
    const apply = screen.getByRole('button', { name: 'Apply configuration' });
    expect(apply).toBeDisabled();
    expect(apply).toHaveAccessibleDescription('No changes to apply. Changes apply to new runs.');
    edit('{');
    expect(apply).toHaveAccessibleDescription('Fix the configuration to apply it.');
    edit(JSON.stringify(restricted));
    expect(apply).toBeEnabled();
    expect(apply).toHaveAccessibleDescription(
      'Changes apply to new runs. Running intents keep their settings.',
    );
  });
});
