import { describe, expect, it } from 'vitest';
import { COMMANDS, GRANT_SCOPES, commandDefinition } from '../agent-command-registry.js';
import { gatewayScopeForCommand } from '../gateway-grant.js';

describe('agent command registry', () => {
  it('declares a valid Gateway grant scope for every command', () => {
    const scopes = new Set(Object.values(GRANT_SCOPES));
    for (const [name, definition] of Object.entries(COMMANDS)) {
      expect(scopes.has(definition.grantScope), `${name} grantScope`).toBe(true);
    }
  });

  it('grants stage, conflict and discussion scopes only to the commands that use them', () => {
    const byScope = (scope) =>
      Object.entries(COMMANDS)
        .filter(([, definition]) => definition.grantScope === scope)
        .map(([name]) => name)
        .toSorted();
    expect(byScope(GRANT_SCOPES.STAGE)).toEqual(['run-stage', 'run-stage-start']);
    expect(byScope(GRANT_SCOPES.CONFLICT)).toEqual(['resolve-conflict']);
    expect(byScope(GRANT_SCOPES.DISCUSSION)).toEqual([
      'discussion-assist-files-start',
      'discussion-assist-start',
    ]);
    expect(byScope(GRANT_SCOPES.EXECUTION)).toEqual(
      [
        'init-ws',
        'init-ws-start',
        'native-prepare-start',
        'native-prepare-anew-start',
        'native-turn-start',
        'promote-units',
        'create-workflow-checkpoint',
        'record-pr',
        'record-learning',
        'record-unit-pr',
        'derive-artifacts',
        'compose-plan-start',
        'quorum-edit-plan-start',
        'quorum-edit-apply-start',
        'repair-structure',
        'inspect',
        'init-lane',
        'merge-lane',
        'reconcile-lane',
        'refresh-intent',
      ].toSorted(),
    );
  });

  // The loop of a native intent asks for the job that prepares the workspace
  // under a second name where runs have written in it, so that an image from
  // before refuses (v2-orchestrator/native.js). Both names are one job: what
  // is registered for one holds for the other.
  it('registers native-prepare-anew-start as the job of native-prepare-start: the same handler and grant scope, and no agent credential', () => {
    const prepare = commandDefinition('native-prepare-start');
    const anew = commandDefinition('native-prepare-anew-start');
    expect(prepare).toEqual({
      handler: 'nativePrepareStart',
      agentAuth: false,
      grantScope: GRANT_SCOPES.EXECUTION,
    });
    expect(anew).toEqual(prepare);
    // The grant that a dispatch under either name carries.
    const execution = { projectId: 'p', intentId: 'i', executionId: 'e', engineData: true };
    const grant = gatewayScopeForCommand({ command: 'native-prepare-anew-start' }, execution);
    expect(grant).toEqual({ mode: 'execution', projectId: 'p', intentId: 'i', executionId: 'e' });
    expect(grant).toEqual(gatewayScopeForCommand({ command: 'native-prepare-start' }, execution));
    // No other command runs that handler.
    expect(
      Object.entries(COMMANDS)
        .filter(([, definition]) => definition.handler === 'nativePrepareStart')
        .map(([name]) => name)
        .toSorted(),
    ).toEqual(['native-prepare-anew-start', 'native-prepare-start']);
  });

  it('keeps commands that touch no execution data grant-free', () => {
    const none = Object.entries(COMMANDS)
      .filter(([, definition]) => definition.grantScope === GRANT_SCOPES.NONE)
      .map(([name]) => name)
      .toSorted();
    expect(none).toEqual(
      ['capabilities', 'managed-runtime-check', 'verify-mcp', 'verify-connection'].toSorted(),
    );
  });
  it('issues execution authority for refresh-intent repository access', () => {
    expect(
      gatewayScopeForCommand(
        { command: 'refresh-intent' },
        {
          projectId: 'p',
          intentId: 'i',
          executionId: 'e',
          engineData: true,
        },
      ),
    ).toEqual({ mode: 'execution', projectId: 'p', intentId: 'i', executionId: 'e' });
  });
});
