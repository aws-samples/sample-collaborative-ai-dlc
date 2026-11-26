import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfigSection, type ConfigSectionItem } from './config-section';

const item = (
  id: string,
  status: ConfigSectionItem['status'],
  extra: Partial<ConfigSectionItem> = {},
): ConfigSectionItem => ({
  id,
  title: id,
  status,
  render: () => <div>{id} body</div>,
  ...extra,
});

const emptyState = {
  title: 'No code host connected',
  description: 'Connect one to start delivering work.',
  action: <button>Connect GitHub</button>,
};

const trigger = (name: string | RegExp) => screen.getByRole('button', { name });
const titleOf = (button: HTMLElement) =>
  button.querySelector('[data-slot="disclosure-title"]')?.textContent?.trim();
const triggerTitles = (buttons: HTMLElement[]) =>
  buttons.filter((b) => b.hasAttribute('aria-expanded')).map(titleOf);

describe('ConfigSection', () => {
  it('(a) nothing configured: empty state with one action, options collapsed in Other options', () => {
    render(
      <ConfigSection
        items={['GitHub', 'GitLab', 'Bitbucket', 'CodeCommit', 'Azure'].map((id) =>
          item(id, 'none'),
        )}
        emptyState={emptyState}
        otherLabel="Other options"
      />,
    );
    expect(screen.getByText('No code host connected')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
    const other = trigger('Other options');
    expect(other).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('GitHub body')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'GitHub' })).not.toBeInTheDocument();
  });

  it('(b) one configured open, the rest collapsed and findable in Other options', async () => {
    const user = userEvent.setup();
    render(
      <ConfigSection
        items={[
          item('GitHub', 'none'),
          item('GitLab', 'configured', { summary: 'GitLab · 3 repositories' }),
          item('Bitbucket', 'none'),
        ]}
        emptyState={emptyState}
        otherLabel="Other options"
      />,
    );
    expect(screen.queryByText('No code host connected')).not.toBeInTheDocument();
    expect(trigger('GitLab')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('GitLab body')).toBeVisible();
    expect(screen.getByText('GitLab · 3 repositories')).toBeVisible();
    expect(screen.getByText('Configured')).toBeVisible();

    const other = trigger('Other options');
    expect(other).toHaveAttribute('aria-expanded', 'false');
    await user.click(other);
    expect(trigger('GitHub')).toHaveAttribute('aria-expanded', 'false');
    expect(trigger('Bitbucket')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('GitHub body')).not.toBeInTheDocument();
    await user.click(trigger('GitHub'));
    expect(screen.getByText('GitHub body')).toBeVisible();
  });

  it('(d) incomplete is collapsed, listed before the others with a warning pill', () => {
    render(
      <ConfigSection
        items={[
          item('GitHub', 'none'),
          item('GitLab', 'incomplete'),
          item('Bitbucket', 'configured'),
        ]}
        emptyState={emptyState}
        otherLabel="Other options"
      />,
    );
    const gitlab = trigger('GitLab');
    expect(gitlab).toHaveAttribute('aria-expanded', 'false');
    const pill = screen.getByText('Setup incomplete');
    expect(pill.closest('[data-tone]')).toHaveAttribute('data-tone', 'warning');
    // Configured before incomplete; both before the Other options group.
    const order = triggerTitles(screen.getAllByRole('button'));
    expect(order.indexOf('Bitbucket')).toBeLessThan(order.indexOf('GitLab'));
    expect(order.indexOf('GitLab')).toBeLessThan(order.indexOf('Other options'));
    expect(screen.queryByText('No code host connected')).not.toBeInTheDocument();
  });

  it('(e) a used-but-broken item comes first, open, with a danger pill', () => {
    render(
      <ConfigSection
        items={[item('GitHub', 'configured'), item('GitLab', 'error'), item('Bitbucket', 'none')]}
        emptyState={emptyState}
        otherLabel="Other options"
      />,
    );
    const order = triggerTitles(screen.getAllByRole('button'));
    expect(order.indexOf('GitLab')).toBeLessThan(order.indexOf('GitHub'));
    expect(trigger('GitLab')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('GitLab body')).toBeVisible();
    expect(screen.getByText('Needs attention').closest('[data-tone]')).toHaveAttribute(
      'data-tone',
      'danger',
    );
  });

  it('(f) unknown status is collapsed with a visible Retry button', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(
      <ConfigSection
        items={[item('GitHub', 'configured'), item('GitLab', 'unknown', { onRetry })]}
        emptyState={emptyState}
        otherLabel="Other options"
      />,
    );
    expect(trigger('GitLab')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Status unavailable').closest('[data-tone]')).toHaveAttribute(
      'data-tone',
      'warning',
    );
    const retry = screen.getByRole('button', { name: /Retry/ });
    expect(retry).toBeVisible();
    await user.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(trigger('GitLab')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /Other options/ })).not.toBeInTheDocument();
  });

  it('keeps a stable order when an item moves none → configured → none', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [bitbucket, setBitbucket] = useState<ConfigSectionItem['status']>('none');
      return (
        <>
          <ConfigSection
            items={[
              item('GitHub', 'configured'),
              item('GitLab', 'configured'),
              item('Bitbucket', bitbucket),
              item('CodeCommit', 'none'),
            ]}
            emptyState={emptyState}
            otherLabel="Other options"
          />
          <button onClick={() => setBitbucket('configured')}>save</button>
          <button onClick={() => setBitbucket('none')}>reset</button>
        </>
      );
    }
    render(<Harness />);
    const openNames = () => triggerTitles(screen.getAllByRole('button', { expanded: true }));
    expect(openNames()).toEqual(['GitHub', 'GitLab']);
    expect(trigger('Other options')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'save' }));
    expect(openNames()).toEqual(['GitHub', 'GitLab', 'Bitbucket']);
    expect(trigger('Other options')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'reset' }));
    expect(openNames()).toEqual(['GitHub', 'GitLab']);
    await user.click(trigger('Other options'));
    const group = trigger('Other options').closest('[data-slot="disclosure"]') as HTMLElement;
    const rows = triggerTitles(within(group).getAllByRole('button')).filter(
      (n) => n !== 'Other options',
    );
    expect(rows).toEqual(['Bitbucket', 'CodeCommit']);
  });

  it('keeps a typed draft when the user collapses and reopens an item', async () => {
    const user = userEvent.setup();
    render(
      <ConfigSection
        items={[
          item('GitHub', 'configured', {
            render: () => <input aria-label="Client secret" />,
          }),
          item('GitLab', 'none', { render: () => <input aria-label="GitLab token" /> }),
        ]}
        emptyState={emptyState}
        otherLabel="Other options"
      />,
    );
    await user.type(screen.getByLabelText('Client secret'), 'typed');
    await user.click(trigger('GitHub'));
    expect(trigger('GitHub')).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger('GitHub'));
    expect(screen.getByLabelText('Client secret')).toHaveValue('typed');
    // An item never opened still never mounts.
    expect(screen.queryByLabelText('GitLab token')).not.toBeInTheDocument();
  });

  it('keeps a typed draft inside the other group when the user collapses the group', async () => {
    const user = userEvent.setup();
    render(
      <ConfigSection
        items={[
          item('GitHub', 'configured'),
          item('GitLab', 'none', { render: () => <input aria-label="GitLab secret" /> }),
        ]}
        emptyState={emptyState}
        otherLabel="Other options"
      />,
    );
    await user.click(trigger('Other options'));
    await user.click(trigger('GitLab'));
    await user.type(screen.getByLabelText('GitLab secret'), 'typed');
    await user.click(trigger('Other options'));
    expect(trigger('Other options')).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger('Other options'));
    expect(screen.getByLabelText('GitLab secret')).toHaveValue('typed');
  });
});
