import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { IntentDetail, IntentStatus } from '@/services/intents';
import {
  IntentActionsMenu,
  cancelConfirmationCopy,
  intentCancelAction,
  intentDeleteAction,
  type IntentActionsMenuProps,
} from './IntentActionsMenu';

function renderMenu(props: Partial<IntentActionsMenuProps> = {}) {
  const handlers = {
    onConfiguration: vi.fn(),
    onReshape: vi.fn(),
    onExport: vi.fn(),
    onAudit: vi.fn(),
    onCancel: vi.fn(() => Promise.resolve()),
    onDelete: vi.fn(() => Promise.resolve()),
  };
  const utils = render(
    <IntentActionsMenu
      intent={{ status: 'WAITING', title: 'Cart quantity stepper' }}
      {...handlers}
      {...props}
    />,
  );
  return { ...utils, handlers };
}

const openMenu = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));
  return screen.findByRole('menu');
};

const menuItemNames = () => screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());

describe('IntentActionsMenu', () => {
  it('is one labelled menu with the shared items in a stable order', async () => {
    renderMenu();
    await openMenu();
    expect(menuItemNames()).toEqual([
      'Intent configuration',
      'Reshape remaining stages',
      'Download workspace',
      'Audit',
      'Cancel run',
      'Delete intent',
    ]);
  });

  it('renders only the items whose handler is provided', async () => {
    renderMenu({ onReshape: undefined, onExport: undefined, onDelete: undefined });
    await openMenu();
    expect(menuItemNames()).toEqual(['Intent configuration', 'Audit', 'Cancel run']);
  });

  it('runs the plain actions without a confirmation', async () => {
    const { handlers } = renderMenu();
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Intent configuration' }));
    expect(handlers.onConfiguration).toHaveBeenCalledTimes(1);
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Audit' }));
    expect(handlers.onAudit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each<IntentStatus>(['WAITING', 'CREATED'])(
    'offers Cancel run when the backend accepts a cancel (%s)',
    async (status) => {
      renderMenu({ intent: { status, title: 'Cart quantity stepper' } });
      await openMenu();
      expect(screen.getByRole('menuitem', { name: 'Cancel run' })).toBeInTheDocument();
    },
  );

  it('FAILED: the cancel only closes the run, so the item says so', async () => {
    renderMenu({ intent: { status: 'FAILED', title: 'Cart quantity stepper' } });
    await openMenu();
    expect(screen.getByRole('menuitem', { name: 'Close failed run' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Cancel run' })).toBeNull();
  });

  it.each<IntentStatus>(['SUCCEEDED', 'CANCELLED', 'DRAFT'])(
    'hides Cancel run once there is nothing left to cancel (%s)',
    async (status) => {
      renderMenu({ intent: { status, title: 'Cart quantity stepper' } });
      await openMenu();
      expect(screen.queryByRole('menuitem', { name: /Cancel run/ })).toBeNull();
    },
  );

  it('RUNNING (including stalled): keeps Cancel run visible but disabled, with the reason', async () => {
    const { handlers } = renderMenu({
      intent: { status: 'RUNNING', title: 'Cart quantity stepper' },
    });
    await openMenu();
    const item = screen.getByRole('menuitem', { name: /Cancel run/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('The engine still reports this run as running');
    await userEvent.click(item);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(handlers.onCancel).not.toHaveBeenCalled();
  });

  it('Cancel run: confirms in an AlertDialog that names the intent, focuses the safe choice, and only proceeds on confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { handlers } = renderMenu();
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel this run?' });
    expect(dialog).toHaveTextContent('Cart quantity stepper');
    expect(dialog).toHaveTextContent(/pending questions/i);
    const keep = screen.getByRole('button', { name: 'Keep run' });
    await waitFor(() => expect(keep).toHaveFocus());
    expect(handlers.onCancel).not.toHaveBeenCalled();

    await userEvent.click(keep);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(handlers.onCancel).not.toHaveBeenCalled();

    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));
    const confirm = await screen.findByRole('button', { name: 'Cancel run' });
    expect(confirm).toHaveClass('bg-destructive');
    await userEvent.click(confirm);
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('Close failed run: the dialog explains that the failed run is closed, then cancels', async () => {
    const { handlers } = renderMenu({ intent: { status: 'FAILED', title: 'cf2-express' } });
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Close failed run' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Close this failed run?' });
    expect(dialog).toHaveTextContent(/failed run "cf2-express" will be closed/i);
    await userEvent.click(screen.getByRole('button', { name: 'Close failed run' }));
    await waitFor(() => expect(handlers.onCancel).toHaveBeenCalledTimes(1));
  });

  it('Delete intent: destructive AlertDialog naming the intent; proceeds only on confirm', async () => {
    const { handlers } = renderMenu();
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete intent' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this intent?' });
    expect(dialog).toHaveTextContent('Cart quantity stepper');
    expect(dialog).toHaveTextContent(/cannot be undone/i);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Keep intent' })).toHaveFocus());
    const confirm = screen.getByRole('button', { name: 'Delete intent' });
    expect(confirm).toHaveClass('bg-destructive');
    await userEvent.click(confirm);
    expect(handlers.onDelete).toHaveBeenCalledTimes(1);
  });

  it('hides Delete while the run is RUNNING (the API refuses it)', async () => {
    renderMenu({ intent: { status: 'RUNNING', title: 'Cart quantity stepper' } });
    await openMenu();
    expect(screen.queryByRole('menuitem', { name: 'Delete intent' })).toBeNull();
  });

  it('keeps the dialog open and busy while the confirmed action is pending', async () => {
    let resolve!: () => void;
    const onCancel = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    renderMenu({ onCancel });
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel run' }));
    expect(screen.getByRole('button', { name: 'Cancel run' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Keep run' })).toBeDisabled();
    resolve();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('closes the dialog when the action rejects, leaving the error to the caller', async () => {
    const onDelete = vi.fn(() => Promise.reject(new Error('Forbidden')));
    renderMenu({ onDelete });
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete intent' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete intent' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('disables Download workspace with a reason when export is unavailable', async () => {
    renderMenu({ exportDisabledReason: 'Not available before the workflow starts' });
    await openMenu();
    const item = screen.getByRole('menuitem', { name: /Download workspace/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('Not available before the workflow starts');
  });

  it('keeps Reshape in the menu, disabled with the reason, when the run state forbids it', async () => {
    const { handlers } = renderMenu({
      intent: { status: 'RUNNING', title: 'Cart quantity stepper' },
      reshapeDisabledReason: 'Only while the run is waiting or has failed',
    });
    await openMenu();
    const item = screen.getByRole('menuitem', { name: /Reshape remaining stages/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('Only while the run is waiting or has failed');
    await userEvent.click(item);
    expect(handlers.onReshape).not.toHaveBeenCalled();
  });

  it('accepts extra consumer items before the destructive group', async () => {
    renderMenu({
      extraItems: (
        <IntentActionsMenu.Item onSelect={() => {}}>Start a new intent</IntentActionsMenu.Item>
      ),
    });
    await openMenu();
    const names = menuItemNames();
    expect(names.indexOf('Start a new intent')).toBeGreaterThan(names.indexOf('Audit'));
    expect(names.indexOf('Start a new intent')).toBeLessThan(names.indexOf('Cancel run'));
  });

  it('places the new-version action after Audit and closes the menu before navigating', async () => {
    const onNewVersion = vi.fn(() => {
      expect(screen.queryByRole('menu')).toBeNull();
      expect(screen.getByRole('button', { name: 'Intent actions' })).toHaveFocus();
    });
    renderMenu({ onNewVersion });
    await openMenu();
    expect(menuItemNames().slice(3)).toEqual([
      'Audit',
      'Rerun intent with another AI-DLC version',
      'Cancel run',
      'Delete intent',
    ]);
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'Rerun intent with another AI-DLC version' }),
    );
    expect(onNewVersion).toHaveBeenCalledOnce();
  });

  describe('focus and modality (WCAG 2.4.3)', () => {
    it('returns focus to the "Intent actions" trigger when a confirmation is dismissed', async () => {
      renderMenu();
      await openMenu();
      await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));
      await screen.findByRole('alertdialog', { name: 'Cancel this run?' });
      await userEvent.click(screen.getByRole('button', { name: 'Keep run' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Intent actions' })).toHaveFocus(),
      );

      await openMenu();
      await userEvent.click(screen.getByRole('menuitem', { name: 'Delete intent' }));
      await screen.findByRole('alertdialog', { name: 'Delete this intent?' });
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Intent actions' })).toHaveFocus(),
      );
    });

    it('returns focus to the trigger after a confirmed action too', async () => {
      renderMenu();
      await openMenu();
      await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Cancel run' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Intent actions' })).toHaveFocus(),
      );
    });

    it('opens a plain action only after the menu has closed and refocused its trigger', async () => {
      const onConfiguration = vi.fn(() => {
        expect(screen.queryByRole('menu')).toBeNull();
        expect(screen.getByRole('button', { name: 'Intent actions' })).toHaveFocus();
      });
      renderMenu({ onConfiguration });
      await openMenu();
      await userEvent.click(screen.getByRole('menuitem', { name: 'Intent configuration' }));
      expect(onConfiguration).toHaveBeenCalledTimes(1);
    });

    it('is a non-modal menu, so only the confirmation dialog hides the page from assistive tech', async () => {
      const { container: page } = renderMenu();
      await openMenu();
      // The open menu must not aria-hide the page: its own cleanup would otherwise
      // race the dialog's and leave the page exposed.
      expect(page).not.toHaveAttribute('aria-hidden');
      await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));
      await screen.findByRole('alertdialog', { name: 'Cancel this run?' });
      await waitFor(() => expect(page).toHaveAttribute('aria-hidden', 'true'));
      await userEvent.click(screen.getByRole('button', { name: 'Keep run' }));
      await waitFor(() => expect(page).not.toHaveAttribute('aria-hidden'));
    });
  });
});

// A native intent runs its agent in a session the API can stop, so Cancel is
// accepted while it runs. A platform run is still refused then.
describe('Cancel while a native intent runs', () => {
  const RUNNING_REASON = 'The engine still reports this run as running.';

  it('is available for a running native intent, and refused for a running platform intent', () => {
    expect(intentCancelAction({ status: 'RUNNING', engine: 'native' })).toEqual({
      label: 'Cancel run',
      disabledReason: null,
      finished: false,
    });
    expect(intentCancelAction({ status: 'RUNNING' })).toEqual({
      label: 'Cancel run',
      disabledReason: RUNNING_REASON,
      finished: false,
    });
  });

  it.each<IntentStatus>(['DRAFT', 'CREATED', 'WAITING', 'FAILED', 'SUCCEEDED', 'CANCELLED'])(
    'follows the rule of a platform intent in every other state (%s)',
    (status) => {
      expect(intentCancelAction({ status, engine: 'native' })).toEqual(
        intentCancelAction({ status }),
      );
      expect(
        cancelConfirmationCopy({ status, engine: 'native', title: 'Health endpoint' }),
      ).toEqual(cancelConfirmationCopy({ status, title: 'Health endpoint' }));
    },
  );

  it('says in the confirmation what stops and what stays', () => {
    expect(
      cancelConfirmationCopy({ status: 'RUNNING', engine: 'native', title: 'Health endpoint' }),
    ).toEqual({
      title: 'Cancel this run?',
      description:
        'The running agent will be stopped and "Health endpoint" will end as cancelled. What the agent wrote stays in the workspace and is not delivered.',
      keep: 'Keep run',
      confirm: 'Cancel run',
    });
  });

  it('still refuses to delete a running intent, native or not', () => {
    expect(intentDeleteAction('RUNNING', { canDelete: true })).toMatchObject({
      disabledReason: RUNNING_REASON,
    });
  });

  it('enables the item of the menu, confirms, and calls the handler', async () => {
    const { handlers } = renderMenu({
      intent: { status: 'RUNNING', engine: 'native', title: 'Health endpoint' },
    });
    await openMenu();
    const item = screen.getByRole('menuitem', { name: 'Cancel run' });
    expect(item).not.toHaveAttribute('aria-disabled');
    // Delete is not offered while the intent runs, as for a platform intent.
    expect(screen.queryByRole('menuitem', { name: /Delete intent/ })).toBeNull();
    await userEvent.click(item);

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('The running agent will be stopped');
    expect(handlers.onCancel).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel run' }));
    await waitFor(() => expect(handlers.onCancel).toHaveBeenCalledTimes(1));
  });

  it('keeps the item of a running platform intent disabled with its reason', async () => {
    const { handlers } = renderMenu({ intent: { status: 'RUNNING', title: 'Cart' } });
    await openMenu();
    const item = screen.getByRole('menuitem', { name: /Cancel run/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent(RUNNING_REASON);
    await userEvent.click(item);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(handlers.onCancel).not.toHaveBeenCalled();
  });
});

// A native intent that failed or was cancelled can be started over: its
// workspace is emptied and set up again. The menu holds the rule, as it does
// for Cancel, and asks before anything is sent.
describe('Start over of a native intent', () => {
  const DESCRIPTION =
    'The workspace is emptied and set up again, and the agent starts from the request of this intent. What the agent wrote and was not delivered is lost, the answers given so far are not passed on, and the agent spends again.';
  const STATUSES: IntentStatus[] = [
    'DRAFT',
    'CREATED',
    'RUNNING',
    'WAITING',
    'SUCCEEDED',
    'FAILED',
    'CANCELLED',
  ];
  const native = (status: IntentStatus) => ({
    status,
    engine: 'native' as const,
    title: 'Health endpoint',
  });
  const renderNative = (status: IntentStatus, props: Partial<IntentActionsMenuProps> = {}) => {
    const onStartOver = vi.fn(() => Promise.resolve());
    const utils = renderMenu({ intent: native(status), onStartOver, ...props });
    return { ...utils, onStartOver };
  };
  const item = () => screen.getByRole('menuitem', { name: /^Start over/ });
  const openConfirmation = async () => {
    await openMenu();
    await userEvent.click(item());
    return screen.findByRole('alertdialog', { name: 'Start this intent over?' });
  };

  it('stands with the items that end or discard something, before them', async () => {
    renderNative('FAILED');
    await openMenu();
    expect(menuItemNames()).toEqual([
      'Intent configuration',
      'Audit',
      'Start over',
      'Close failed run',
      'Delete intent',
    ]);
    expect(item()).not.toHaveAttribute('aria-disabled');
  });

  it('is offered for a cancelled native intent, where nothing is left to cancel', async () => {
    renderNative('CANCELLED');
    await openMenu();
    expect(menuItemNames().slice(1)).toEqual(['Audit', 'Start over', 'Delete intent']);
  });

  it('is the one item below the line for a member who may neither cancel nor delete', async () => {
    renderNative('CANCELLED', { onCancel: undefined, onDelete: undefined });
    await openMenu();
    expect(menuItemNames().slice(1)).toEqual(['Audit', 'Start over']);
    expect(screen.getAllByRole('separator')).toHaveLength(1);
  });

  it.each<IntentStatus>(['DRAFT', 'CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED'])(
    'is left out for a %s native intent',
    async (status) => {
      renderNative(status);
      await openMenu();
      expect(screen.queryByRole('menuitem', { name: /Start over/ })).toBeNull();
    },
  );

  it.each(STATUSES)('is left out for a %s platform intent', async (status) => {
    const onStartOver = vi.fn();
    renderMenu({ intent: { status, title: 'Cart quantity stepper' }, onStartOver });
    await openMenu();
    expect(screen.queryByRole('menuitem', { name: /Start over/ })).toBeNull();
  });

  it('is left out of a menu that is given no handler for it', async () => {
    renderMenu({ intent: native('FAILED') });
    await openMenu();
    expect(screen.queryByRole('menuitem', { name: /Start over/ })).toBeNull();
    expect(menuItemNames().slice(1)).toEqual(['Audit', 'Close failed run', 'Delete intent']);
  });

  it('asks in a destructive AlertDialog that says what is lost, and "Keep workspace" sends nothing', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { onStartOver } = renderNative('FAILED');

    const dialog = await openConfirmation();
    expect(within(dialog).getByText(DESCRIPTION)).toBeInTheDocument();
    expect(dialog).toHaveTextContent('What the agent wrote and was not delivered is lost');
    // A native intent has neither.
    expect(dialog).not.toHaveTextContent(/stage|workflow/i);
    const keep = within(dialog).getByRole('button', { name: 'Keep workspace' });
    await waitFor(() => expect(keep).toHaveFocus());
    expect(within(dialog).getByRole('button', { name: 'Start over' })).toHaveClass(
      'bg-destructive',
    );
    expect(onStartOver).not.toHaveBeenCalled();

    await userEvent.click(keep);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onStartOver).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Intent actions' })).toHaveFocus(),
    );
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('leaves the intent as it is when the confirmation is dismissed with Escape', async () => {
    const { onStartOver } = renderNative('CANCELLED');
    await openConfirmation();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onStartOver).not.toHaveBeenCalled();
  });

  it('calls the handler once when it is confirmed, and closes', async () => {
    const { handlers, onStartOver } = renderNative('FAILED');
    const dialog = await openConfirmation();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start over' }));

    await waitFor(() => expect(onStartOver).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    // It is no cancel and no delete.
    expect(handlers.onCancel).not.toHaveBeenCalled();
    expect(handlers.onDelete).not.toHaveBeenCalled();
  });

  it('ends the confirmation with what the intent has cost so far', async () => {
    const spent = {
      metricId: 'm-1',
      stageInstanceId: null,
      metrics: { tokensInput: 1000, tokensOutput: 200 },
      timestamp: '2026-12-08T10:00:00.000Z',
      cost: {
        model: null,
        inputCost: 0.3,
        outputCost: 0.12,
        totalCost: 0.42,
        currency: 'USD',
        priced: true,
        estimated: false,
      },
    } as IntentDetail['metrics'][number];
    renderNative('FAILED', { metrics: [spent] });
    const dialog = await openConfirmation();
    expect(
      within(dialog).getByText(`${DESCRIPTION} So far this intent has cost $0.42.`),
    ).toBeInTheDocument();
  });

  it('keeps the dialog open and busy while the start over is pending', async () => {
    let resolve!: () => void;
    const onStartOver = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    renderNative('FAILED', { onStartOver });
    const dialog = await openConfirmation();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start over' }));

    expect(within(dialog).getByRole('button', { name: 'Start over' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(within(dialog).getByRole('button', { name: 'Start over' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Keep workspace' })).toBeDisabled();
    // A second press while it runs sends nothing more.
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(onStartOver).toHaveBeenCalledTimes(1);

    resolve();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('closes when the start over is refused, and can be pressed again', async () => {
    const onStartOver = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('Intent is RUNNING, cannot start over'))
      .mockResolvedValue(undefined);
    renderNative('FAILED', { onStartOver });

    await userEvent.click(
      within(await openConfirmation()).getByRole('button', { name: 'Start over' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onStartOver).toHaveBeenCalledTimes(1);

    await userEvent.click(
      within(await openConfirmation()).getByRole('button', { name: 'Start over' }),
    );
    await waitFor(() => expect(onStartOver).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('shows a reader who may not start it over the item, disabled with the reason', async () => {
    const { onStartOver } = renderNative('FAILED', {
      startOverDisabledReason: 'You have view-only access to this space.',
    });
    await openMenu();
    expect(item()).toHaveAttribute('aria-disabled', 'true');
    expect(item()).toHaveTextContent('You have view-only access to this space.');
    await userEvent.click(item());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onStartOver).not.toHaveBeenCalled();
  });

  it('leaves the confirmations of Cancel and Delete as they were beside it', async () => {
    const { handlers, onStartOver } = renderNative('FAILED');
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Close failed run' }));
    const close = await screen.findByRole('alertdialog', { name: 'Close this failed run?' });
    expect(close).toHaveTextContent(
      'The failed run "Health endpoint" will be closed and its pending questions retired. History and documents are preserved.',
    );
    await userEvent.click(within(close).getByRole('button', { name: 'Keep run' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete intent' }));
    const remove = await screen.findByRole('alertdialog', { name: 'Delete this intent?' });
    expect(remove).toHaveTextContent(
      '"Health endpoint" and all of its documents, questions, discussions and run history will be permanently removed. This cannot be undone.',
    );
    await userEvent.click(within(remove).getByRole('button', { name: 'Delete intent' }));
    await waitFor(() => expect(handlers.onDelete).toHaveBeenCalledTimes(1));
    expect(handlers.onCancel).not.toHaveBeenCalled();
    expect(onStartOver).not.toHaveBeenCalled();
  });
});

// "Reshape remaining stages", "Download workspace" and "Rerun intent with
// another AI-DLC version" act on the stage plan of a platform intent. The menu
// leaves them out for a native intent, whatever its caller passes: the cases
// below pass every handler, and neither reason that would disable an item.
describe('What only a platform intent has in its menu', () => {
  const PLATFORM_ONLY = [
    'Reshape remaining stages',
    'Download workspace',
    'Rerun intent with another AI-DLC version',
  ];
  // The items that end or discard something, by the status of the intent.
  const NATIVE_RUN_ITEMS: [IntentStatus, string[]][] = [
    ['DRAFT', ['Delete intent']],
    ['CREATED', ['Cancel run', 'Delete intent']],
    ['RUNNING', ['Cancel run']],
    ['WAITING', ['Cancel run', 'Delete intent']],
    ['SUCCEEDED', ['Delete intent']],
    ['FAILED', ['Start over', 'Close failed run', 'Delete intent']],
    ['CANCELLED', ['Start over', 'Delete intent']],
  ];
  const PLATFORM_RUN_ITEMS: [IntentStatus, string[]][] = [
    ['DRAFT', ['Delete intent']],
    ['CREATED', ['Cancel run', 'Delete intent']],
    ['RUNNING', ['Cancel runThe engine still reports this run as running.']],
    ['WAITING', ['Cancel run', 'Delete intent']],
    ['SUCCEEDED', ['Delete intent']],
    ['FAILED', ['Close failed run', 'Delete intent']],
    ['CANCELLED', ['Delete intent']],
  ];
  const everyHandler = () => ({ onNewVersion: vi.fn(), onStartOver: vi.fn() });

  it.each(NATIVE_RUN_ITEMS)(
    'leaves the three out for a %s native intent, and keeps every other item in its place',
    async (status, runItems) => {
      renderMenu({
        intent: { status, engine: 'native', title: 'Health endpoint' },
        ...everyHandler(),
      });
      await openMenu();
      expect(menuItemNames()).toEqual(['Intent configuration', 'Audit', ...runItems]);
      // One line, between the items that open something and those that end something.
      expect(screen.getAllByRole('separator')).toHaveLength(1);
    },
  );

  it.each(PLATFORM_RUN_ITEMS)(
    'keeps the three, in their places, for a %s platform intent',
    async (status, runItems) => {
      renderMenu({ intent: { status, title: 'Cart quantity stepper' }, ...everyHandler() });
      await openMenu();
      expect(menuItemNames()).toEqual([
        'Intent configuration',
        'Reshape remaining stages',
        'Download workspace',
        'Audit',
        'Rerun intent with another AI-DLC version',
        ...runItems,
      ]);
      expect(screen.getAllByRole('separator')).toHaveLength(1);
    },
  );

  it('leaves them out for a native intent also when the caller would show them disabled', async () => {
    renderMenu({
      intent: { status: 'RUNNING', engine: 'native', title: 'Health endpoint' },
      ...everyHandler(),
      reshapeDisabledReason: 'Only while the run is waiting or has failed',
      exportDisabledReason: 'Preparing workspace…',
    });
    await openMenu();
    for (const name of PLATFORM_ONLY) {
      expect(screen.queryByRole('menuitem', { name: new RegExp(`^${name}`) })).toBeNull();
    }
    expect(screen.queryByText('Only while the run is waiting or has failed')).toBeNull();
    expect(screen.queryByText('Preparing workspace…')).toBeNull();
  });

  // The line stands between two groups of items. With the three gone, a menu
  // that holds nothing else above the line has no line.
  it('draws no line above "Start over" when a native intent is given these three and nothing else above it', async () => {
    render(
      <IntentActionsMenu
        intent={{ status: 'CANCELLED', engine: 'native', title: 'Health endpoint' }}
        onReshape={vi.fn()}
        onExport={vi.fn()}
        onNewVersion={vi.fn()}
        onStartOver={vi.fn()}
      />,
    );
    await openMenu();
    expect(menuItemNames()).toEqual(['Start over']);
    expect(screen.queryByRole('separator')).toBeNull();
  });

  it('renders no menu for a native intent that is given these three alone, and the menu of a platform intent', async () => {
    const only = { onReshape: vi.fn(), onExport: vi.fn(), onNewVersion: vi.fn() };
    const native = render(
      <IntentActionsMenu
        intent={{ status: 'SUCCEEDED', engine: 'native', title: 'Health endpoint' }}
        {...only}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Intent actions' })).toBeNull();
    native.unmount();

    render(<IntentActionsMenu intent={{ status: 'SUCCEEDED', title: 'Cart' }} {...only} />);
    await openMenu();
    expect(menuItemNames()).toEqual(PLATFORM_ONLY);
    expect(screen.queryByRole('separator')).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Download workspace' }));
    expect(only.onExport).toHaveBeenCalledTimes(1);
  });
});
