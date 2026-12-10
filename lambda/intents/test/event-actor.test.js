import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// Every event this Lambda writes says who acted as stable values (the account
// id of a person, or `actorType: 'system'`), not only the display name. A new
// call that forgets it fails here. This reads the source, so it is a tripwire
// for the call sites, not proof of what a row contains: the route tests check
// the stored rows.
const SOURCE = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

// The object literal passed to each call, found by matching braces.
const callArguments = (source, callee) => {
  const calls = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(`${callee}({`, from);
    if (at === -1) return calls;
    const open = at + callee.length + 1;
    let depth = 0;
    let end = open;
    for (; end < source.length; end += 1) {
      if (source[end] === '{') depth += 1;
      if (source[end] === '}') depth -= 1;
      if (depth === 0) break;
    }
    const line = source.slice(0, at).split('\n').length;
    calls.push({ line, text: source.slice(open, end + 1) });
    from = end;
  }
};

const occurrences = (source, text) => source.split(text).length - 1;

describe('event actor identity in the intents Lambda', () => {
  const appends = callArguments(SOURCE, '.appendEvent');
  const repairs = callArguments(SOURCE, 'repairExpiredDurableExecution');

  it('parses every event write', () => {
    // A call the scan cannot parse (`appendEvent(payload)`) must not slip by.
    expect(appends).toHaveLength(occurrences(SOURCE, '.appendEvent('));
    expect(repairs).toHaveLength(occurrences(SOURCE, 'repairExpiredDurableExecution('));
    expect(appends.length).toBeGreaterThan(20);
  });

  // Routes that change a run's state record who did it. A route listed here
  // whose handler writes no event fails.
  it.each([
    'handleStartIntent',
    'handleCancelIntent',
    'handleResumeIntent',
    'handleGateAnswer',
    'handleGateRevise',
    'handleRetryDelivery',
    'handleRepairIntent',
    'handleRewindIntent',
    'handleRecomposeIntent',
    'handleExportIntent',
  ])('%s writes an event', (name) => {
    const start = SOURCE.indexOf(`const ${name} = async`);
    expect(start).toBeGreaterThan(-1);
    const next = SOURCE.indexOf('\nconst handle', start + 1);
    const body = SOURCE.slice(start, next === -1 ? undefined : next);
    expect(body).toMatch(/\.appendEvent\(\{|repairExpiredDurableExecution\(\{/);
  });

  it('passes an actor id or type on every event write', () => {
    const missing = [...appends, ...repairs]
      .filter(({ text }) => !/\.\.\.humanActor\(|\bactorType(:|,)/.test(text))
      .map(({ line }) => `index.js:${line}`);
    expect(missing).toEqual([]);
  });
});
