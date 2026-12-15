import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@/test/query';
import { MemoryRouter } from 'react-router';
import { IntentRow } from './IntentRow';
import type { Intent } from '@/services/intents';

// The mark of a native intent in the list of a space.

const NOW = Date.parse('2026-12-04T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

function intent(id: string, status: Intent['status'], extra: Partial<Intent> = {}): Intent {
  return {
    id,
    title: `Intent ${id}`,
    status,
    createdAt: hoursAgo(3),
    updatedAt: hoursAgo(2),
    completedAt: null,
    currentStage: null,
    pendingHumanTaskId: null,
    workflowId: 'aidlc-v2',
    ...extra,
  } as Intent;
}
const native = (id: string, status: Intent['status'], extra: Partial<Intent> = {}) =>
  intent(id, status, { engine: 'native', workflowId: null, ...extra });

const renderRows = (...intents: Intent[]) =>
  render(
    <MemoryRouter>
      <ul>
        {intents.map((row) => (
          <IntentRow key={row.id} projectId="p1" intent={row} now={NOW} />
        ))}
      </ul>
    </MemoryRouter>,
  );

const row = (id: string) => {
  const item = screen
    .getAllByRole('listitem')
    .find((li) => li.getAttribute('data-intent-id') === id);
  expect(item).toBeDefined();
  return within(item as HTMLElement);
};

describe('IntentRow for a native intent', () => {
  it.each(['DRAFT', 'CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'] as const)(
    'marks a %s native intent in front of its meta line',
    (status) => {
      renderRows(native('n1', status));
      const badge = row('n1').getByTestId('native-intent-badge');
      expect(badge).toHaveTextContent('Native');
      expect(badge).toHaveAccessibleName('Native intent');
      expect(row('n1').getByTestId('intent-row-meta')).toContainElement(badge);
      expect(row('n1').getByTestId('intent-row-meta').firstElementChild).toBe(badge);
    },
  );

  it('leaves a platform intent unmarked, in the same list', () => {
    renderRows(native('n1', 'FAILED'), intent('p1', 'FAILED'));
    expect(row('n1').getByTestId('native-intent-badge')).toBeInTheDocument();
    expect(row('p1').queryByTestId('native-intent-badge')).toBeNull();
    expect(row('p1').getByTestId('intent-row-meta')).toHaveTextContent(/^Failed 2 h ago$/);
  });

  it('keeps the mark when the row has nothing else to say', () => {
    renderRows(
      native('n1', 'DRAFT', { createdAt: null, updatedAt: null }),
      intent('p1', 'DRAFT', { createdAt: null, updatedAt: null }),
    );
    expect(row('n1').getByTestId('intent-row-meta')).toHaveTextContent(/^Native$/);
    expect(row('p1').queryByTestId('intent-row-meta')).toBeNull();
  });

  it('keeps the text of the meta line after the mark', () => {
    renderRows(native('n1', 'FAILED'));
    expect(row('n1').getByTestId('intent-row-meta')).toHaveTextContent(/^Native\s*Failed 2 h ago$/);
  });

  // While its agent works, a native intent writes nothing a list reads but its
  // own row, which the loop touches: the row keeps it from reading as stalled.
  it('reads a running native intent as running while its row was touched five minutes ago', () => {
    renderRows(native('n1', 'RUNNING', { updatedAt: minutesAgo(5) }));
    expect(row('n1').getByText('Running')).toBeInTheDocument();
    expect(row('n1').queryByText(/Stalled/)).toBeNull();
  });

  it('reads it as stalled once its row was last touched forty minutes ago', () => {
    renderRows(native('n1', 'RUNNING', { updatedAt: minutesAgo(40) }));
    expect(row('n1').getByTestId('intent-row-meta')).toHaveTextContent(/Stalled/);
    expect(row('n1').queryByText('Running')).toBeNull();
  });

  // Once its run reported a stage, a native intent names it as the row of a
  // platform intent does; without one its row reads as it did.
  describe('with the stage its run is at', () => {
    const meta = (id: string) => row(id).getByTestId('intent-row-meta');
    const TIMED_OUT = {
      failureReason: 'native_turn_timeout',
      failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
    };

    it.each([
      [
        'waits for an answer',
        'WAITING',
        { currentStage: 'requirements-analysis', pendingHumanTaskId: 'q-1' },
        /Requirements Analysis/,
      ],
      [
        'runs',
        'RUNNING',
        { currentStage: 'code-generation', updatedAt: minutesAgo(5) },
        /Code Generation · Updated 5 min ago$/,
      ],
      [
        'failed',
        'FAILED',
        { currentStage: 'code-generation', ...TIMED_OUT },
        /Failed at Code Generation · 2 h ago$/,
      ],
    ] as const)(
      'names the stage of a native intent that %s, as for a platform intent',
      (_what, status, extra, text) => {
        renderRows(native('n1', status, extra), intent('p1', status, extra));

        expect(meta('n1')).toHaveTextContent(text);
        // The two rows read alike, but for the mark.
        expect(meta('n1').textContent).toBe(`Native${meta('p1').textContent}`);
      },
    );

    it('says at which stage a native intent stalled', () => {
      const stalled = { currentStage: 'code-generation', updatedAt: minutesAgo(40) };
      renderRows(native('n1', 'RUNNING', stalled), intent('p1', 'RUNNING', stalled));

      expect(meta('n1')).toHaveTextContent(/Stalled at Code Generation/);
      expect(meta('n1').textContent).toBe(`Native${meta('p1').textContent}`);
    });

    it.each([
      ['failed', 'FAILED', TIMED_OUT, /^Native\s*Failed 2 h ago$/],
      ['stalled', 'RUNNING', { updatedAt: minutesAgo(40) }, /^Native\s*Stalled/],
    ] as const)(
      'names no stage for a native intent that %s before its run reported one',
      (_what, status, extra, text) => {
        renderRows(native('n1', status, extra));

        expect(meta('n1')).toHaveTextContent(text);
        expect(meta('n1')).not.toHaveTextContent(/ at /);
      },
    );
  });
});
