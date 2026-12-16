import { describe, expect, it, vi } from 'vitest';
import {
  CreateScheduleCommand,
  ResourceNotFoundException,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import {
  DEFAULT_REFRESH_SETTINGS,
  createScheduleManager,
  normalizeRefreshSettings,
  refreshSettingsView,
  scheduleExpression,
} from '../refresh-schedule.js';

const SETTINGS = {
  enabled: true,
  frequency: 'weekly',
  day: 1,
  time: '03:30',
  timeZone: 'Europe/London',
  patchStandard: true,
};

const TARGET = {
  name: 'aidlc-environment-refresh-dev',
  groupName: 'default',
  targetArn: 'arn:aws:lambda:eu-west-1:111111111111:function:control',
  roleArn: 'arn:aws:iam::111111111111:role/refresh-scheduler',
};

describe('refresh settings', () => {
  it('fills in defaults and accepts a valid schedule', () => {
    expect(normalizeRefreshSettings({})).toEqual(DEFAULT_REFRESH_SETTINGS);
    expect(normalizeRefreshSettings(SETTINGS)).toEqual(SETTINGS);
  });

  it.each([
    [{ enabled: 'yes' }, 'enabled'],
    [{ frequency: 'hourly' }, 'frequency'],
    [{ day: 7 }, 'day'],
    [{ time: '3:30' }, 'time'],
    [{ timeZone: 'Mars/Olympus' }, 'timeZone'],
    // Intl resolves abbreviations such as BST to unrelated zones.
    [{ timeZone: 'BST' }, 'timeZone'],
    [{ patchStandard: 1 }, 'patchStandard'],
  ])('refuses %j', (input, path) => {
    expect(() => normalizeRefreshSettings({ ...SETTINGS, ...input })).toThrow(
      expect.objectContaining({
        statusCode: 400,
        issues: [expect.objectContaining({ path })],
      }),
    );
  });

  it('shows the saved settings with the last run and no schedule state of its own', () => {
    const view = refreshSettingsView({
      pk: 'SETTINGS#ENVIRONMENTS',
      sk: 'REFRESH',
      ...SETTINGS,
      lastRun: { runId: 'run-1' },
      updatedAt: '2026-12-16T00:00:00.000Z',
      updatedBy: 'admin@example.com',
    });

    expect(view).toEqual({
      ...SETTINGS,
      lastRun: { runId: 'run-1' },
      updatedAt: '2026-12-16T00:00:00.000Z',
      updatedBy: 'admin@example.com',
    });
    expect(refreshSettingsView(null)).toMatchObject({ ...DEFAULT_REFRESH_SETTINGS, lastRun: null });
  });
});

describe('the Scheduler expression', () => {
  it.each([
    [{ frequency: 'daily', day: 3, time: '03:30' }, 'cron(30 3 * * ? *)'],
    [{ frequency: 'weekly', day: 0, time: '23:05' }, 'cron(5 23 ? * SUN *)'],
    [{ frequency: 'weekly', day: 6, time: '00:00' }, 'cron(0 0 ? * SAT *)'],
  ])('for %j is %s', (settings, expression) => {
    expect(scheduleExpression(settings)).toBe(expression);
  });
});

describe('the schedule manager', () => {
  it('updates the schedule with its time zone and the refresh target', async () => {
    const client = { send: vi.fn().mockResolvedValue({}) };

    await createScheduleManager({ client, ...TARGET }).apply(SETTINGS);

    const [command] = client.send.mock.calls[0];
    expect(command).toBeInstanceOf(UpdateScheduleCommand);
    expect(command.input).toMatchObject({
      Name: TARGET.name,
      GroupName: 'default',
      ScheduleExpression: 'cron(30 3 ? * MON *)',
      ScheduleExpressionTimezone: 'Europe/London',
      State: 'ENABLED',
      FlexibleTimeWindow: { Mode: 'OFF' },
      Target: { Arn: TARGET.targetArn, RoleArn: TARGET.roleArn },
    });
    // Scheduler fills in the occurrence time, which names the run's requests.
    expect(JSON.parse(command.input.Target.Input)).toEqual({
      action: 'refresh',
      trigger: 'schedule',
      scheduledAt: '<aws.scheduler.scheduled-time>',
    });
  });

  it('creates the schedule the first time, disabled when the refresh is off', async () => {
    const client = {
      send: vi
        .fn()
        .mockRejectedValueOnce(new ResourceNotFoundException({ message: 'missing', $metadata: {} }))
        .mockResolvedValueOnce({}),
    };

    await createScheduleManager({ client, ...TARGET }).apply({ ...SETTINGS, enabled: false });

    const [command] = client.send.mock.calls[1];
    expect(command).toBeInstanceOf(CreateScheduleCommand);
    expect(command.input).toMatchObject({ Name: TARGET.name, State: 'DISABLED' });
  });

  it('reports a schedule it cannot change as unavailable', async () => {
    const client = {
      send: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
    };

    await expect(
      createScheduleManager({ client, ...TARGET }).apply(SETTINGS),
    ).rejects.toMatchObject({ statusCode: 502, code: 'REFRESH_SCHEDULE_UNAVAILABLE' });
  });

  it('refuses to apply settings when the deployment did not provide the schedule', async () => {
    const client = { send: vi.fn() };

    await expect(
      createScheduleManager({ client, ...TARGET, roleArn: '' }).apply(SETTINGS),
    ).rejects.toMatchObject({ statusCode: 503, code: 'REFRESH_SCHEDULE_NOT_CONFIGURED' });
    expect(client.send).not.toHaveBeenCalled();
  });
});
