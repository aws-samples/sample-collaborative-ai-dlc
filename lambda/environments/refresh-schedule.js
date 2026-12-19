// The scheduled refresh's settings and its EventBridge Scheduler schedule.
//
// Scheduler owns the cron expression, the time zone, daylight saving and every
// future invocation. The admin API (index.js) owns the mutable configuration:
// saving the settings creates or updates the one schedule, enabled or
// disabled. Terraform only provides the schedule's name, its group, the
// control Lambda as target and the role Scheduler invokes it with. The stored
// settings (store.getRefreshSettings) are what the admin panel shows and what a
// scheduled invocation reads.
import { CreateScheduleCommand, UpdateScheduleCommand } from '@aws-sdk/client-scheduler';

export const REFRESH_FREQUENCIES = ['daily', 'weekly'];

export const DEFAULT_REFRESH_SETTINGS = Object.freeze({
  enabled: false,
  frequency: 'weekly',
  // 0 (Sunday) to 6 (Saturday), used when weekly.
  day: 1,
  time: '03:00',
  timeZone: 'UTC',
  // Also prepare a patched Standard revision: OS updates on the deployed core.
  patchStandard: true,
});

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
// An IANA name (Region/City) or UTC. Intl also accepts abbreviations such as
// BST, which it resolves to unrelated zones, so those are refused.
const IANA_TIME_ZONE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/;

const validTimeZone = (timeZone) => {
  if (timeZone !== 'UTC' && !IANA_TIME_ZONE.test(timeZone)) return false;
  try {
    return Boolean(new Intl.DateTimeFormat('en-GB', { timeZone }).resolvedOptions().timeZone);
  } catch {
    return false;
  }
};

/** Validated settings from a request body, with defaults for omitted fields. */
export const normalizeRefreshSettings = (input = {}) => {
  const settings = { ...DEFAULT_REFRESH_SETTINGS };
  for (const key of Object.keys(DEFAULT_REFRESH_SETTINGS)) {
    if (input[key] !== undefined) settings[key] = input[key];
  }
  const issues = [];
  const issue = (path, message) => issues.push({ path, message });
  for (const flag of ['enabled', 'patchStandard']) {
    if (typeof settings[flag] !== 'boolean') issue(flag, `${flag} must be true or false`);
  }
  if (!REFRESH_FREQUENCIES.includes(settings.frequency)) {
    issue('frequency', 'frequency must be daily or weekly');
  }
  if (!Number.isInteger(settings.day) || settings.day < 0 || settings.day > 6) {
    issue('day', 'day must be 0 (Sunday) to 6 (Saturday)');
  }
  if (typeof settings.time !== 'string' || !TIME_PATTERN.test(settings.time)) {
    issue('time', 'time must be HH:MM (24-hour)');
  }
  if (typeof settings.timeZone !== 'string' || !validTimeZone(settings.timeZone)) {
    issue('timeZone', 'time zone must be an IANA name');
  }
  if (issues.length) {
    throw Object.assign(new Error('Invalid refresh settings'), { statusCode: 400, issues });
  }
  return settings;
};

/** The stored record as the API returns it: defaults filled in, keys dropped. */
export const refreshSettingsView = (item) => ({
  ...Object.fromEntries(
    Object.entries(DEFAULT_REFRESH_SETTINGS).map(([key, value]) => [key, item?.[key] ?? value]),
  ),
  lastRun: item?.lastRun ?? null,
  updatedAt: item?.updatedAt ?? null,
  updatedBy: item?.updatedBy ?? null,
});

/** The Scheduler cron expression; the time zone is set beside it. */
export const scheduleExpression = ({ frequency, day, time }) => {
  const [hour, minute] = time.split(':').map(Number);
  return frequency === 'daily'
    ? `cron(${minute} ${hour} * * ? *)`
    : `cron(${minute} ${hour} ? * ${DAYS[day]} *)`;
};

// What each scheduled invocation of the control Lambda receives. Scheduler
// replaces the placeholder with the occurrence's time, which stays the same
// across retries of that occurrence: it names the run's rebuild requests.
const TARGET_INPUT = JSON.stringify({
  action: 'refresh',
  trigger: 'schedule',
  scheduledAt: '<aws.scheduler.scheduled-time>',
});

export const createScheduleManager = ({ client, name, groupName, targetArn, roleArn }) => {
  const apply = async (settings) => {
    if (!name || !groupName || !targetArn || !roleArn) {
      throw Object.assign(new Error('The refresh schedule is not configured on this deployment'), {
        statusCode: 503,
        code: 'REFRESH_SCHEDULE_NOT_CONFIGURED',
      });
    }
    const input = {
      Name: name,
      GroupName: groupName,
      ScheduleExpression: scheduleExpression(settings),
      ScheduleExpressionTimezone: settings.timeZone,
      State: settings.enabled ? 'ENABLED' : 'DISABLED',
      FlexibleTimeWindow: { Mode: 'OFF' },
      Target: {
        Arn: targetArn,
        RoleArn: roleArn,
        Input: TARGET_INPUT,
        // Delivery retries; the Lambda's own retries cover a failed run.
        RetryPolicy: { MaximumRetryAttempts: 3, MaximumEventAgeInSeconds: 3600 },
      },
    };
    try {
      try {
        await client.send(new UpdateScheduleCommand(input));
      } catch (error) {
        if (error?.name !== 'ResourceNotFoundException') throw error;
        await client.send(new CreateScheduleCommand(input));
      }
    } catch (error) {
      throw Object.assign(new Error(`Unable to update the refresh schedule: ${error.message}`), {
        statusCode: 502,
        code: 'REFRESH_SCHEDULE_UNAVAILABLE',
      });
    }
  };
  return { apply };
};
