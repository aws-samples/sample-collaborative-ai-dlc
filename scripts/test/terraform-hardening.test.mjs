import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  MESSAGE_GUARD_PENDING_SECONDS,
  NOTIFICATION_REDACTION_REPEAT_SECONDS,
  NOTIFICATION_RETRY_MAX_SECONDS,
  PENDING_NOTIFICATION_ATTRIBUTE,
  PENDING_NOTIFICATION_DUE_ATTRIBUTE,
  PENDING_NOTIFICATIONS_INDEX,
} from '../../lambda/discussions/constants.js';
import { GATE_PENDING_DETAIL_TYPE } from '../../lambda/shared/gate-pending-notice.js';
import { NOTIFICATION_MESSAGE_FRESH_SECONDS } from '../../lambda/shared/notification-ingest.js';
import {
  NOTIFICATION_PUBLISH_TIMEOUT_MS,
  NOTIFICATION_REQUEST_DETAIL_TYPE,
  NOTIFICATION_REQUEST_SOURCE,
} from '../../lambda/shared/notification-publisher.js';
import {
  NOTIFICATION_CREATED_AT_INDEX,
  NOTIFICATION_PARTITION_KEY,
  NOTIFICATION_SORT_KEY,
  NOTIFICATION_TTL_ATTRIBUTE,
  NOTIFICATION_UNREAD_ATTRIBUTE,
  NOTIFICATION_UNREAD_INDEX,
} from '../../lambda/shared/notification-store-record.js';
import {
  NOTIFICATION_SETTINGS_PARTITION_KEY,
  NOTIFICATION_SETTINGS_SORT_KEY,
} from '../../lambda/shared/notification-settings.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const count = (text, pattern) => text.match(pattern)?.length ?? 0;

test('application SDK IDs opt out of Powertools rewriting in every Lambda environment', () => {
  let checked = 0;
  for (const path of readdirSync(join(root, 'terraform/modules'), { recursive: true })) {
    if (!path.endsWith('.tf')) continue;
    const source = read(`terraform/modules/${path}`);
    // Includes inline Lambda maps and the shared users/intents/cognito maps.
    for (const [, environment] of source.matchAll(
      /(?:environment_variables|\w+_environment)\s*=\s*(?:merge\()?\{([\s\S]*?)^\s*\}/gm,
    )) {
      if (!environment.includes('AWS_SDK_UA_APP_ID')) continue;
      checked += 1;
      assert.match(
        environment,
        /POWERTOOLS_SDK_UA_APP_ID_DISABLED\s*=\s*"true"/,
        `${path} must preserve its application ID at Powertools import time`,
      );
    }
  }
  assert.ok(checked >= 40, `Expected the platform's Lambda environments, found ${checked}`);
  assert.ok(
    !read('terraform/main.tf').includes('/PTEnv/'),
    'The old marker workaround must be removed',
  );
});

test('version selection is enabled by default and explicit deployment overrides remain authoritative', () => {
  for (const path of ['terraform/variables.tf', 'terraform/modules/api/lambda/variables.tf']) {
    assert.match(
      read(path),
      /variable "aidlc_release_pinning" \{[^}]*default\s+= "on"/,
      `${path} must enable prepared versions by default`,
    );
  }
  assert.match(read('terraform/main.tf'), /aidlc_release_pinning\s+= var\.aidlc_release_pinning/);
  assert.match(
    read('.github/workflows/deploy-demo.yml'),
    /if \[\[ -n "\$AIDLC_RELEASE_PINNING" \]\]; then[\s\S]*?hcl_string "\$AIDLC_RELEASE_PINNING"/,
  );
});

const resourceBlocks = (text, resourceType) => {
  const pattern = new RegExp(`resource "${resourceType}" "([^"]+)" \\{`, 'g');
  return [...text.matchAll(pattern)].map((match) => {
    let depth = 1;
    let escaped = false;
    let inString = false;
    let index = match.index + match[0].length;

    for (; index < text.length && depth > 0; index += 1) {
      const character = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') inString = false;
      } else if (character === '"') {
        inString = true;
      } else if (character === '{') {
        depth += 1;
      } else if (character === '}') {
        depth -= 1;
      }
    }

    return { body: text.slice(match.index, index), name: match[1] };
  });
};
const moduleBlock = (text, moduleName) => {
  const block = text.match(new RegExp(`module "${moduleName}" \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  assert.ok(block, `missing module "${moduleName}"`);
  return block;
};
const lambdaModuleBlocks = (text) =>
  [...text.matchAll(/^module "([^"]+)" \{/gm)]
    .map((match) => moduleBlock(text, match[1]))
    .filter((block) => /source\s+= "terraform-aws-modules\/lambda\/aws"/.test(block));
const dynamodbCallerRoles = (text) =>
  [
    ...new Set(
      resourceBlocks(text, 'aws_iam_role_policy')
        .filter(({ body }) => body.includes('"dynamodb:'))
        .flatMap(({ body }) => {
          const roleMapName = body.match(/for_each\s*=\s*local\.(\w+)/)?.[1];
          const roleMap = roleMapName
            ? (text.match(new RegExp(`\\b${roleMapName}\\s*=\\s*\\{[^}]*\\}`))?.[0] ?? '')
            : '';
          return [...`${body}\n${roleMap}`.matchAll(/aws_iam_role\.([^.]+)\./g)].map(
            (match) => match[1],
          );
        }),
    ),
  ].toSorted();
const kmsAuthorizedRoles = (text) =>
  [...moduleBlock(text, 'dynamodb_kms_runtime_access').matchAll(/=\s*aws_iam_role\.([^.]+)\.name/g)]
    .map((match) => match[1])
    .toSorted();

test('all DynamoDB tables support CMK encryption and durable tables are recoverable', () => {
  const applicationTables = read('terraform/modules/data/dynamodb/main.tf');
  assert.equal(count(applicationTables, /resource "aws_dynamodb_table"/g), 14);
  assert.equal(count(applicationTables, /server_side_encryption \{/g), 14);
  assert.equal(count(applicationTables, /deletion_protection_enabled/g), 12);
  assert.equal(count(applicationTables, /point_in_time_recovery/g), 12);

  const integrationTables = read('terraform/modules/git/main.tf');
  assert.equal(count(integrationTables, /resource "aws_dynamodb_table"/g), 4);
  assert.equal(count(integrationTables, /server_side_encryption \{/g), 4);
  assert.equal(count(integrationTables, /deletion_protection_enabled/g), 4);
  assert.equal(count(integrationTables, /point_in_time_recovery/g), 4);

  const agentcore = read('terraform/modules/compute/agentcore/main.tf');
  assert.match(
    agentcore,
    /resource "aws_dynamodb_table" "v2_executions"[\s\S]*?deletion_protection_enabled = var\.deletion_protection[\s\S]*?server_side_encryption \{[\s\S]*?point_in_time_recovery/,
  );
});

test('the notification store table has the key, indexes, time to live and stream the store uses', () => {
  const table = resourceBlocks(
    read('terraform/modules/data/dynamodb/main.tf'),
    'aws_dynamodb_table',
  ).find(({ name }) => name === 'notification_store');
  assert.ok(table, 'missing the notification store table');

  // Arguments of the table itself are indented by two spaces, those of its
  // blocks by four.
  const argument = (name) => table.body.match(new RegExp(`^  ${name}\\s*=\\s*(.+)$`, 'm'))?.[1];
  const blocks = (type) =>
    [...table.body.matchAll(new RegExp(`^  ${type} \\{([^}]*)\\}`, 'gm'))].map(([, body]) =>
      Object.fromEntries(
        [...body.matchAll(/^\s*(\w+)\s*=\s*(.+)$/gm)].map(([, name, value]) => [name, value]),
      ),
    );

  assert.equal(argument('hash_key'), `"${NOTIFICATION_PARTITION_KEY}"`);
  assert.equal(argument('range_key'), `"${NOTIFICATION_SORT_KEY}"`);
  assert.deepEqual(blocks('local_secondary_index'), [
    {
      name: `"${NOTIFICATION_CREATED_AT_INDEX}"`,
      range_key: '"createdAt"',
      projection_type: '"ALL"',
    },
    {
      name: `"${NOTIFICATION_UNREAD_INDEX}"`,
      range_key: `"${NOTIFICATION_UNREAD_ATTRIBUTE}"`,
      projection_type: '"INCLUDE"',
      non_key_attributes: '["expiresAt"]',
    },
  ]);
  assert.deepEqual(blocks('ttl'), [
    { attribute_name: `"${NOTIFICATION_TTL_ATTRIBUTE}"`, enabled: 'true' },
  ]);
  // The delivery of new notifications reads the new content of a record.
  assert.equal(argument('stream_enabled'), 'true');
  assert.equal(argument('stream_view_type'), '"NEW_IMAGE"');
});

test('the notification settings table has the key the settings library uses, and keeps its items', () => {
  const table = resourceBlocks(
    read('terraform/modules/data/dynamodb/main.tf'),
    'aws_dynamodb_table',
  ).find(({ name }) => name === 'notification_settings');
  assert.ok(table, 'missing the notification settings table');

  const argument = (name) => table.body.match(new RegExp(`^  ${name}\\s*=\\s*(.+)$`, 'm'))?.[1];
  assert.equal(argument('hash_key'), `"${NOTIFICATION_SETTINGS_PARTITION_KEY}"`);
  assert.equal(argument('range_key'), `"${NOTIFICATION_SETTINGS_SORT_KEY}"`);
  assert.equal(argument('deletion_protection_enabled'), 'var.deletion_protection');
  // Only OAuth attempts carry this attribute. Permanent settings have no TTL.
  assert.match(table.body, /ttl \{\s*attribute_name\s*=\s*"expiresAt"\s*enabled\s*=\s*true\s*\}/);
});

test('the discussion locks table has the index the notification recovery pass queries', () => {
  const table = resourceBlocks(
    read('terraform/modules/data/dynamodb/main.tf'),
    'aws_dynamodb_table',
  ).find(({ name }) => name === 'discussion_locks');
  assert.ok(table, 'missing the discussion locks table');

  const attributes = Object.fromEntries(
    [
      ...table.body.matchAll(
        /^  attribute \{\s*name\s*=\s*"([^"]+)"\s*type\s*=\s*"([^"]+)"\s*\}/gm,
      ),
    ].map(([, name, type]) => [name, type]),
  );
  assert.deepEqual(attributes, {
    lockId: 'S',
    [PENDING_NOTIFICATION_ATTRIBUTE]: 'S',
    [PENDING_NOTIFICATION_DUE_ATTRIBUTE]: 'N',
  });

  const indexes = resourceBlocks(
    table.body.replaceAll('  global_secondary_index {', 'resource "index" "gsi" {'),
    'index',
  );
  assert.equal(indexes.length, 1);
  const [{ body: index }] = indexes;
  assert.match(index, new RegExp(`^\\s*name\\s*=\\s*"${PENDING_NOTIFICATIONS_INDEX}"$`, 'm'));
  // The recovery pass reads the whole marker from the index.
  assert.match(index, /^\s*projection_type\s*=\s*"ALL"$/m);
  assert.deepEqual(
    [
      ...index.matchAll(
        /key_schema \{\s*attribute_name\s*=\s*"([^"]+)"\s*key_type\s*=\s*"([^"]+)"\s*\}/g,
      ),
    ].map(([, name, type]) => [name, type]),
    [
      [PENDING_NOTIFICATION_ATTRIBUTE, 'HASH'],
      [PENDING_NOTIFICATION_DUE_ATTRIBUTE, 'RANGE'],
    ],
  );
  // A marker has no expiry: the time to live stays on the attribute only the
  // other record kinds carry.
  assert.match(
    table.body,
    /^  ttl \{\s*attribute_name\s*=\s*"expiresAt"\s*enabled\s*=\s*true\s*\}/m,
  );
});

test('the rule of the notification writer matches the event the publisher sends, within the time a redaction waits', () => {
  const ingest = read('terraform/modules/api/lambda/notification-ingest.tf');
  const local = (name) => ingest.match(new RegExp(`^  ${name}\\s*=\\s*(.+)$`, 'm'))?.[1];

  assert.equal(local('notification_request_source'), `"${NOTIFICATION_REQUEST_SOURCE}"`);
  assert.equal(local('notification_request_detail_type'), `"${NOTIFICATION_REQUEST_DETAIL_TYPE}"`);

  // An integration puts its rules on the source of the outbound notification
  // events. That source is never the one of the requests: not by default, and
  // not by the choice of a deployment.
  const variables = read('terraform/variables.tf');
  const source = variables.slice(variables.indexOf('variable "notification_event_source" {'));
  const outbound = source.slice(0, source.indexOf('\n}\n'));
  assert.notEqual(outbound.match(/^  default\s*=\s*"([^"]+)"$/m)?.[1], NOTIFICATION_REQUEST_SOURCE);
  assert.ok(
    outbound.includes(`var.notification_event_source != "${NOTIFICATION_REQUEST_SOURCE}"`),
    'a deployment must not be able to give the outbound events the source of the requests',
  );

  // Three times that depend on each other. The bus and the function try a
  // request for no longer than the writer stores it with its excerpt, so no
  // request loses its text on the way. And the discussions function repeats
  // the requests of a redaction later than that, so a request the writer
  // stores with its excerpt is corrected afterwards. The room in between is
  // for a request that is published after the redaction began, by a run that
  // read the message before: a run of that function ends within the pending
  // window of its message guard.
  const seconds = [
    'notification_ingest_delivery_seconds',
    'notification_ingest_retry_seconds',
    'notification_ingest_timeout_seconds',
  ].map((name) => Number(local(name)));
  assert.ok(seconds.every((value) => Number.isInteger(value) && value > 0));
  assert.ok(seconds.reduce((sum, value) => sum + value) <= NOTIFICATION_MESSAGE_FRESH_SECONDS);
  assert.ok(
    NOTIFICATION_MESSAGE_FRESH_SECONDS + MESSAGE_GUARD_PENDING_SECONDS <=
      NOTIFICATION_REDACTION_REPEAT_SECONDS,
  );
});

test('the rule of the gate notices matches the event the orchestrator sends and hands it to the intents function', () => {
  const gates = read('terraform/modules/api/lambda/gate-notifications.tf');
  const main = read('terraform/modules/api/lambda/main.tf');
  const block = (source, header) => {
    const start = source.indexOf(header);
    assert.notEqual(start, -1, `${header} is missing`);
    return source.slice(start, source.indexOf('\n}\n', start));
  };

  // The notice has the source of the notification requests and a detail type
  // of its own: the rule of the writer and a rule of an integration on the
  // outbound `gate.pending` event never get it.
  assert.equal(
    gates.match(/^  gate_pending_detail_type\s*=\s*(.+)$/m)?.[1],
    `"${GATE_PENDING_DETAIL_TYPE}"`,
  );
  assert.notEqual(GATE_PENDING_DETAIL_TYPE, NOTIFICATION_REQUEST_DETAIL_TYPE);
  assert.notEqual(GATE_PENDING_DETAIL_TYPE, 'gate.pending');
  const rule = block(gates, 'resource "aws_cloudwatch_event_rule" "gate_notifications" {');
  assert.match(rule, /event_bus_name\s*=\s*aws_cloudwatch_event_bus\.notifications\.name/);
  assert.match(rule, /source\s*=\s*\[local\.notification_request_source\]/);
  assert.match(rule, /"detail-type"\s*=\s*\[local\.gate_pending_detail_type\]/);

  // The intents function owns the rule of who may act on a gate. A notice the
  // bus cannot hand over ends in the dead-letter queue of that function, whose
  // policy lets the bus send from this rule.
  const target = block(gates, 'resource "aws_cloudwatch_event_target" "gate_notifications" {');
  assert.match(target, /arn\s*=\s*module\.intents_lambda\.lambda_function_arn/);
  assert.match(target, /arn\s*=\s*aws_sqs_queue\.intents_attachment_events_dlq\.arn/);
  const permission = block(gates, 'resource "aws_lambda_permission" "gate_notifications" {');
  assert.match(permission, /function_name\s*=\s*module\.intents_lambda\.lambda_function_name/);
  assert.match(permission, /source_arn\s*=\s*aws_cloudwatch_event_rule\.gate_notifications\.arn/);
  assert.match(
    block(main, 'resource "aws_sqs_queue_policy" "intents_attachment_events_dlq" {'),
    /aws_cloudwatch_event_rule\.gate_notifications\.arn/,
  );

  // The orchestrator publishes the notice and the intents function the
  // notification requests: each is told the bus and may put events on it, and
  // the orchestrator still reads no membership.
  const publishers = gates.match(/\bgate_notification_publishers\s*=\s*\{[^}]*\}/)?.[0];
  assert.deepEqual(
    [...publishers.matchAll(/aws_iam_role\.([^.]+)\.id/g)].map(([, role]) => role),
    ['v2_orchestrator', 'intents'],
  );
  assert.match(
    block(gates, 'resource "aws_iam_role_policy" "gate_notifications" {'),
    /Statement\s*=\s*\[local\.internal_event_publish_statements\[each\.key\]\]/,
  );
  const busName = /NOTIFICATION_REQUEST_BUS\s*=\s*aws_cloudwatch_event_bus\.notifications\.name/;
  assert.match(block(main, 'module "v2_orchestrator_lambda" {'), busName);
  assert.match(block(main, '  intents_environment = merge({'), busName);
  const membership = read('terraform/modules/api/lambda/membership.tf');
  assert.doesNotMatch(
    membership.match(/\bmembership_readers\s*=\s*\{[^}]*\}/)[0],
    /v2_orchestrator/,
  );
  assert.doesNotMatch(
    block(main, 'module "v2_orchestrator_lambda" {'),
    /ACCESS_TABLE|SSO_ROLE_CONFIG/,
  );
});

// The calls that put an event on the bus of the platform, with the source
// and detail type of the event. `null` is the detail type the call names in
// its first argument.
const EVENT_PUBLISH_CALLS = {
  createNotificationPublisher: ['internal', NOTIFICATION_REQUEST_DETAIL_TYPE],
  publishGatePendingNotice: ['internal', GATE_PENDING_DETAIL_TYPE],
  notifyGatePending: ['outbound', 'gate.pending'],
  publishNotificationEvent: ['outbound', null],
};
const eventPublishHelpers = Object.keys(EVENT_PUBLISH_CALLS).join('|');
const eventPublishCall = new RegExp(`\\b(${eventPublishHelpers})\\(\\s*(?:'([^']*)')?`, 'g');
const eventPublishHelperName = new RegExp(`\\b(?:${eventPublishHelpers})\\b`, 'g');
const renamedEventPublishHelper = new RegExp(`\\b(?:${eventPublishHelpers})\\s+as\\b`);
const importDeclaration = /^import\s[\w$*{}\s,]+\sfrom\s*'[^']+';/gm;

const isProductionSource = (path) =>
  /\.[cm]?js$/.test(path) &&
  !/\.test\.[cm]?js$/.test(path) &&
  // A dot directory holds build output (the .build bundle of a function), not
  // source: the test reads what is committed.
  !/(^|\/)(test|node_modules|\.[^/]+)\//.test(path);
const sourceFilesOf = (directory) =>
  readdirSync(join(root, directory), { recursive: true })
    .filter(isProductionSource)
    .map((path) => join(directory, path));

// The events one file puts on the bus, as [source, detail type]. The test
// reads the detail types from the calls, so a helper must be imported under
// its own name and called, not handed to other code.
const publishedEventsIn = (path) => {
  const text = read(path);
  assert.doesNotMatch(text, /PutEventsCommand/, `${path} must publish through a shared helper`);
  for (const declaration of text.match(importDeclaration) ?? []) {
    assert.doesNotMatch(
      declaration,
      renamedEventPublishHelper,
      `${path} must import the publishing helpers under their own names`,
    );
  }
  const code = text.replace(importDeclaration, '');
  const calls = [...code.matchAll(eventPublishCall)];
  assert.equal(
    count(code, eventPublishHelperName),
    calls.length,
    `${path} must call the publishing helpers, not pass them to other code`,
  );
  return calls.map(([, call, literal]) => {
    const [source, fixed] = EVENT_PUBLISH_CALLS[call];
    const detailType = fixed ?? literal;
    assert.ok(detailType, `${path}: ${call} must name its detail type as a string literal`);
    return [source, detailType];
  });
};

// The events the code of one Lambda workspace puts on the bus, by source.
const publishedEventsOf = (workspace) => {
  const events = { internal: new Set(), outbound: new Set() };
  for (const path of sourceFilesOf(`lambda/${workspace}`)) {
    for (const [source, detailType] of publishedEventsIn(path)) events[source].add(detailType);
  }
  return events;
};

const lambdaModuleText = () =>
  readdirSync(join(root, 'terraform/modules/api/lambda'))
    .filter((file) => file.endsWith('.tf'))
    .map((file) => read(`terraform/modules/api/lambda/${file}`))
    .join('\n');

// The text between a line that starts with `header` and the first `end`.
const sectionOf = (text, header, end) => {
  const start = text.indexOf(header);
  assert.notEqual(start, -1, `${header} is missing`);
  return text.slice(start, text.indexOf(end, start));
};

// One map of detail types in the locals of main.tf, by function. A value is a
// string or a local of the module.
const eventTypeMap = (name) => {
  const module = lambdaModuleText();
  const localValue = (local) =>
    module.match(new RegExp(`^  ${local}\\s*=\\s*"([^"]+)"$`, 'm'))?.[1];
  const body = module.match(new RegExp(`^  ${name} = \\{\\n([\\s\\S]*?)\\n  \\}$`, 'm'))?.[1];
  assert.ok(body, `local ${name} is missing`);
  return Object.fromEntries(
    [...body.matchAll(/^ {4}(\w+)\s*=\s*\[([^\]]*)\]$/gm)].map(([, key, list]) => [
      key,
      list.split(',').map((item) => {
        const value = item.trim();
        return value.startsWith('local.') ? localValue(value.slice(6)) : JSON.parse(value);
      }),
    ]),
  );
};

// The entries `<function> = aws_iam_role.<role>.id` of a map, as [function, role].
const roleEntries = (section) =>
  [...section.matchAll(/^ +(\w+)\s*=\s*aws_iam_role\.(\w+)\.id$/gm)].map(([, key, role]) => [
    key,
    role,
  ]);

test('each function may put on the bus exactly the events its code publishes', () => {
  // The shared helpers are the only code that sends to the bus, and only the
  // outbound feed calls another one of them (notifyGatePending).
  const sharedFiles = sourceFilesOf('lambda/shared');
  assert.deepEqual(sharedFiles.filter((path) => /PutEventsCommand/.test(read(path))).toSorted(), [
    'lambda/shared/gate-pending-notice.js',
    'lambda/shared/notification-events.js',
    'lambda/shared/notification-publisher.js',
  ]);
  assert.deepEqual(
    sharedFiles.filter((path) => count(read(path), eventPublishHelperName) > 0).toSorted(),
    [
      'lambda/shared/gate-pending-notice.js',
      'lambda/shared/notification-events.js',
      'lambda/shared/notification-publisher.js',
    ],
    'only the shared files that define the publishing helpers name them',
  );

  const allowed = {
    internal: eventTypeMap('internal_event_types'),
    outbound: eventTypeMap('notification_event_types'),
  };
  const workspaces = readdirSync(join(root, 'lambda'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !['shared', 'node_modules'].includes(entry.name))
    .map((entry) => entry.name);
  for (const source of ['internal', 'outbound']) {
    const published = {};
    for (const workspace of workspaces) {
      const detailTypes = [...publishedEventsOf(workspace)[source]].toSorted();
      if (detailTypes.length > 0) published[workspace.replaceAll('-', '_')] = detailTypes;
    }
    const granted = Object.fromEntries(
      Object.entries(allowed[source]).map(([key, detailTypes]) => [key, detailTypes.toSorted()]),
    );
    assert.deepEqual(
      published,
      granted,
      `the ${source} events each function publishes must be the ones its role may put on the bus`,
    );
  }
});

test('each function of the event maps gets its events on the role it runs with', () => {
  const module = lambdaModuleText();
  const lambdaRoleOf = (name) =>
    sectionOf(module, `module "${name}_lambda" {`, '\n}\n').match(
      /^ {2}lambda_role\s*=\s*aws_iam_role\.(\w+)\.arn$/m,
    )?.[1];

  // The notification requests and the gate notice: a statement of
  // internal_event_publish_statements, in the inline policy of a role or in
  // the policy of the gate notifications for each of its publishers.
  const inline = [
    ...module.matchAll(/^resource "aws_iam_role_policy" "\w+" \{\n([\s\S]*?)\n\}$/gm),
  ].flatMap(([, body]) => {
    const role = body.match(/^ {2}role\s*=\s*aws_iam_role\.(\w+)\.id$/m)?.[1];
    return [...body.matchAll(/local\.internal_event_publish_statements\.(\w+)/g)].map(([, key]) => [
      key,
      role,
    ]);
  });
  const gatePolicy = sectionOf(
    module,
    'resource "aws_iam_role_policy" "gate_notifications" {',
    '\n}\n',
  );
  assert.match(gatePolicy, /for_each\s*=\s*local\.gate_notification_publishers\n/);
  assert.match(gatePolicy, /role\s*=\s*each\.value\n/);
  assert.match(gatePolicy, /Statement = \[local\.internal_event_publish_statements\[each\.key\]\]/);
  const gate = roleEntries(sectionOf(module, '  gate_notification_publishers = {', '\n  }\n'));
  assert.equal(
    count(module, /local\.internal_event_publish_statements\b/g),
    inline.length + 1,
    'the internal statements are used only in the inline policies of the roles and in the gate notifications',
  );
  const internal = [...inline, ...gate];
  assert.deepEqual(
    internal.map(([key]) => key).toSorted(),
    Object.keys(eventTypeMap('internal_event_types')).toSorted(),
    'each function of internal_event_types gets its statement once',
  );

  // The outbound events: one policy for each publisher, while enabled.
  const outboundPolicy = sectionOf(
    module,
    'resource "aws_iam_role_policy" "notification_events" {',
    '\n}\n',
  );
  assert.match(outboundPolicy, /for_each\s*=\s*local\.notification_event_publishers\n/);
  assert.match(outboundPolicy, /role\s*=\s*each\.value\n/);
  assert.match(
    outboundPolicy,
    /"events:detail-type" = local\.notification_event_types\[each\.key\]/,
  );
  const outbound = roleEntries(
    sectionOf(
      module,
      '  notification_event_publishers = var.notification_events_enabled ? {',
      '} : {}',
    ),
  );
  assert.deepEqual(
    outbound.map(([key]) => key).toSorted(),
    Object.keys(eventTypeMap('notification_event_types')).toSorted(),
    'each function of notification_event_types is a publisher of the outbound events',
  );

  for (const [key, role] of [...internal, ...outbound]) {
    assert.equal(
      role,
      lambdaRoleOf(key),
      `${key}: the permission must be on the role of the function`,
    );
  }
});

// The entries of notification_log_alarms, by key: the counted event, the
// field it is filtered on, and the periods it must be logged in.
const notificationLogAlarms = () => {
  const alarms = read('terraform/modules/api/lambda/notification-alarms.tf');
  const start = alarms.indexOf('  notification_log_alarms = {');
  assert.notEqual(start, -1, 'notification_log_alarms is missing');
  const map = alarms.slice(start, alarms.indexOf('\n  }\n', start));
  const parsed = [...map.matchAll(/^ {4}([\w-]+) = \{\n([\s\S]*?)^ {4}\}$/gm)];
  assert.equal(parsed.length, count(map, /^ {4}\S+\s*=/gm), 'an entry was not parsed');
  for (const [, key, body] of parsed) {
    if (/^\s*when\s*=/m.test(body)) {
      assert.match(body, /^\s*when\s*=\s*\{[^}]*\bfield\s*=\s*"[^"]+"/m, `${key}: no field`);
    }
  }
  return {
    alarms,
    entries: Object.fromEntries(
      parsed.map(([, key, body]) => [
        key,
        {
          event: body.match(/^\s*event\s*=\s*"([^"]+)"$/m)?.[1],
          field: body.match(/^\s*when\s*=\s*\{[^}]*\bfield\s*=\s*"([^"]+)"/m)?.[1],
          periods: body.match(
            /^\s*periods\s*=\s*\{\s*evaluated\s*=\s*(\d+),\s*breaching\s*=\s*(\d+)\s*\}$/m,
          ),
        },
      ]),
    ),
  };
};

// Runs on every pull request, so a change to the code of a function cannot
// silence an alarm while the Terraform checks, which run only on changes to
// terraform/, do not see it.
test('every counted notification log line, and the field it is filtered on, is still written by its function', () => {
  const sources = {
    'delivery-failed': 'lambda/notification-delivery/index.js',
    'delivery-not-recorded': 'lambda/notification-delivery/index.js',
    'slack-failed': 'lambda/notification-delivery/slack.js',
    'slack-connection-failed': 'lambda/notification-delivery/slack.js',
    'gate-notice-not-published': 'lambda/shared/gate-pending-notice.js',
    'gate-notifications-failed': 'lambda/intents/gate-notifications.js',
    'gate-notice-rejected': 'lambda/intents/gate-notifications.js',
    'discussion-publish-failed': 'lambda/discussions/notifications.js',
    'discussion-redaction-publish-failed': 'lambda/discussions/notifications.js',
  };
  const { entries } = notificationLogAlarms();
  assert.deepEqual(Object.keys(entries).toSorted(), Object.keys(sources).toSorted());
  for (const [key, { event, field }] of Object.entries(entries)) {
    const source = read(sources[key]);
    assert.ok(event, `${key} names no event`);
    assert.ok(source.includes(`event: '${event}'`), `${sources[key]} no longer logs ${event}`);
    if (field) {
      // Not assert.match: it would print the whole source as the actual value.
      assert.ok(
        new RegExp(`^\\s*${field},$`, 'm').test(source),
        `${sources[key]} no longer logs ${field}`,
      );
    }
  }
});

test('the redaction alarm stays raised while the recovery pass keeps failing', () => {
  const { alarms, entries } = notificationLogAlarms();
  const [, evaluated, breaching] = entries['discussion-redaction-publish-failed'].periods ?? [];
  const block = (source, header) => {
    const start = source.indexOf(header);
    assert.notEqual(start, -1, `${header} is missing`);
    return source.slice(start, source.indexOf('\n}\n', start));
  };
  const resource = block(alarms, 'resource "aws_cloudwatch_metric_alarm" "notification_log" {');
  const period = Number(resource.match(/^\s*period\s*=\s*(\d+)$/m)?.[1]);
  const schedule = block(
    read('terraform/modules/api/lambda/main.tf'),
    'resource "aws_cloudwatch_event_rule" "discussion_notification_recovery" {',
  );
  assert.match(schedule, /^\s*schedule_expression\s*=\s*"rate\(1 minute\)"$/m);
  // Once the failures are NOTIFICATION_RETRY_MAX_SECONDS apart, plus the
  // minute until the next pass and the deadline of the publish that fails,
  // every window the alarm looks at must still hold `breaching` of them,
  // each in a period of its own. Markers due before it delay a retry
  // further; the window leaves room for that.
  const gap =
    NOTIFICATION_RETRY_MAX_SECONDS + 60 + Math.ceil(NOTIFICATION_PUBLISH_TIMEOUT_MS / 1000);
  assert.ok(
    NOTIFICATION_RETRY_MAX_SECONDS >= period,
    'two retries of the same redaction must fall in periods of their own',
  );
  assert.ok(
    Number(evaluated) * period >= Number(breaching) * gap,
    `${breaching} of ${evaluated} periods of ${period} s can hold fewer than ${breaching} failures ${gap} s apart: the alarm clears while the redaction still fails`,
  );
});

test('Neptune and production S3 resources resist accidental deletion', () => {
  const neptune = read('terraform/modules/data/neptune/main.tf');
  assert.match(neptune, /deletion_protection\s+= var\.deletion_protection/);
  assert.match(neptune, /backup_retention_period\s+= var\.backup_retention_period/);
  assert.match(neptune, /skip_final_snapshot\s+= var\.skip_final_snapshot/);
  assert.match(neptune, /resource "random_id" "final_snapshot_suffix"/);
  assert.match(
    neptune,
    /final_snapshot_identifier\s+= var\.skip_final_snapshot \? null : "\$\{trim\(substr\(var\.name_prefix, 0, 39\), "-"\)\}-neptune-final-\$\{random_id\.final_snapshot_suffix\[0\]\.hex\}"/,
  );

  const s3 = read('terraform/modules/data/s3/main.tf');
  assert.equal(count(s3, /force_destroy = var\.environment != "prod"/g), 3);

  const frontend = read('terraform/modules/frontend/main.tf');
  assert.equal(count(frontend, /force_destroy = var\.environment != "prod"/g), 1);
});

test('new Neptune clusters are encrypted without replacing an existing cluster', () => {
  const neptune = read('terraform/modules/data/neptune/main.tf');
  assert.match(
    neptune,
    /resource "aws_neptune_cluster" "main" \{[\s\S]*?storage_encrypted = true[\s\S]*?kms_key_arn\s+= var\.kms_key_arn != "" \? var\.kms_key_arn : null[\s\S]*?lifecycle \{\s*ignore_changes = \[storage_encrypted, kms_key_arn\]\s*\}/,
  );
  assert.match(
    read('terraform/modules/data/neptune/variables.tf'),
    /variable "kms_key_arn"[\s\S]*?default\s+= ""/,
  );
  assert.match(
    moduleBlock(read('terraform/main.tf'), 'neptune'),
    /kms_key_arn\s+= var\.kms_key_arn/,
  );
});

test('applies leave the WebSocket stage route settings alone, so they cannot write zero limits', () => {
  const websocket = read('terraform/modules/realtime/websocket.tf');
  const stage = websocket.match(/resource "aws_apigatewayv2_stage" "main" \{[\s\S]*?\n\}/)[0];
  assert.match(stage, /lifecycle \{\s*ignore_changes = \[default_route_settings\]\s*\}/);
  assert.doesNotMatch(stage, /default_route_settings\s*\{|dynamic "default_route_settings"/);
});

test('the Neptune instance class is configurable without changing existing instances', () => {
  const variables = read('terraform/variables.tf');
  assert.match(
    variables,
    /variable "neptune_instance_class" \{[\s\S]*?default\s+= "db\.t3\.medium"\s+validation \{/,
  );
  assert.match(variables, /variable "neptune_apply_immediately" \{[\s\S]*?default\s+= false\s*\}/);
  const neptune = moduleBlock(read('terraform/main.tf'), 'neptune');
  assert.match(neptune, /instance_class\s+= var\.neptune_instance_class/);
  assert.match(neptune, /apply_immediately\s+= var\.neptune_apply_immediately/);
});

test('the OS package epoch reaches every image build and refreshes only the last layer', () => {
  for (const path of [
    'terraform/variables.tf',
    'terraform/modules/compute/agentcore/variables.tf',
    'terraform/modules/realtime/yjs-server/variables.tf',
  ]) {
    const variable = read(path).match(/variable "os_packages_epoch" \{[\s\S]*?\n\}/)?.[0];
    assert.ok(variable, `${path} must declare os_packages_epoch`);
    assert.match(variable, /default\s+= ""\s+nullable\s+= false/);
    assert.ok(variable.includes('regex("^[A-Za-z0-9._:-]{0,64}$", var.os_packages_epoch)'), path);
  }
  const main = read('terraform/main.tf');
  for (const name of ['agentcore', 'yjs_server']) {
    assert.match(moduleBlock(main, name), /os_packages_epoch\s+= var\.os_packages_epoch/);
  }
  assert.match(
    read('terraform/outputs.tf'),
    /output "os_packages_epoch" \{[^}]*value\s+= var\.os_packages_epoch/,
  );
  assert.match(
    read('terraform/outputs.tf'),
    /output "prebuilt_images" \{[^}]*var\.agentcore_image_tag == null[^}]*var\.yjs_image_tag == null/,
  );
  // The module tests override the builds, so only this guards their inputs.
  for (const [path, name, prefix] of [
    ['terraform/modules/compute/agentcore/main.tf', 'agentcore_docker_build', 'agentcore'],
    ['terraform/modules/compute/agentcore/main.tf', 'agentcore_docker_build_amd64', 'agentcore'],
    ['terraform/modules/realtime/yjs-server/main.tf', 'yjs_docker_build', 'yjs'],
  ]) {
    const block = moduleBlock(read(path), name);
    assert.match(block, new RegExp(`build_args\\s+= local\\.${prefix}_build_args\\n`), name);
    assert.match(block, new RegExp(`dir_sha = local\\.${prefix}_build_sha\\n`), name);
  }
  for (const [path, upgrade] of [
    ['lambda/agentcore/Dockerfile', 'apt-get upgrade'],
    ['lambda/yjs-server/Dockerfile', 'apk upgrade'],
  ]) {
    const dockerfile = read(path);
    const runs = dockerfile.split(/^RUN /m).slice(1);
    const refresh = runs.at(-1);
    // Last RUN, so a new epoch leaves the tool and dependency layers cached.
    assert.ok(refresh.includes('${OS_PACKAGES_EPOCH}') && refresh.includes(upgrade), path);
    // Without an epoch (CI, pre-built images) the layer must not change anything.
    assert.ok(
      refresh.startsWith('if [ -n "${OS_PACKAGES_EPOCH}" ]; then'),
      `${path} must skip the refresh without an epoch`,
    );
    assert.ok(
      dockerfile.search(/^ARG OS_PACKAGES_EPOCH=""$/m) < dockerfile.lastIndexOf('\nRUN '),
      path,
    );
    assert.ok(
      dockerfile.lastIndexOf('\nRUN ') < dockerfile.search(/^USER /m),
      `${path} must refresh as root`,
    );
    assert.match(dockerfile, /^LABEL aidlc\.os-packages-epoch="\$\{OS_PACKAGES_EPOCH\}"$/m);
  }
});

test('root KMS configuration accepts existing keys without owning their lifecycle', () => {
  const rootVariables = read('terraform/variables.tf');
  assert.doesNotMatch(rootVariables, /variable "kms_mode"/);
  assert.match(rootVariables, /variable "kms_key_arn"[\s\S]*?default\s+= ""/);
  assert.match(rootVariables, /variable "skip_final_snapshot"[\s\S]*?default\s+= false/);

  const rootMain = read('terraform/main.tf');
  assert.doesNotMatch(rootMain, /module "data_kms"/);
  assert.doesNotMatch(rootMain, /resource "aws_kms_(key|alias)"/);
  assert.match(rootMain, /kms_key_arn\s+= var\.kms_key_arn/);
  assert.match(
    rootMain,
    /module "neptune"[\s\S]*?skip_final_snapshot\s+= var\.skip_final_snapshot/,
  );
  assert.match(rootMain, /condition\s+= var\.environment != "prod" \|\| !var\.skip_final_snapshot/);

  const example = read('terraform/environments/dev.tfvars.example');
  assert.doesNotMatch(example, /^kms_mode\s+=/m);
  assert.match(example, /^kms_key_arn\s+= ""$/m);
  assert.match(example, /^deletion_protection\s+= true$/m);
  assert.match(example, /^backup_retention_period\s+= 7$/m);
  assert.match(example, /^skip_final_snapshot\s+= false$/m);
});

test('lambda_vpc_scope all places every Lambda in private subnets', () => {
  const variables = read('terraform/variables.tf');
  assert.match(
    variables,
    /variable "lambda_vpc_scope"[\s\S]*?contains\(\["required", "public-egress", "all"\]/,
  );

  const rootMain = read('terraform/main.tf');
  for (const moduleName of ['auth', 'realtime', 'managed_environments']) {
    const block = moduleBlock(rootMain, moduleName);
    assert.match(block, /lambda_vpc_scope\s+= var\.lambda_vpc_scope/);
    assert.match(block, /module\.networking\.private_subnet_ids/);
    assert.match(block, /module\.networking\.default_security_group_id/);
  }

  for (const path of [
    'terraform/modules/api/lambda/main.tf',
    'terraform/modules/api/lambda/notifications.tf',
    'terraform/modules/api/lambda/notification-settings.tf',
    'terraform/modules/api/lambda/notification-ingest.tf',
    'terraform/modules/api/lambda/notification-delivery.tf',
    'terraform/modules/api/agents.tf',
    'terraform/modules/auth/main.tf',
    'terraform/modules/realtime/lambda.tf',
    'terraform/modules/compute/managed-environments/main.tf',
  ]) {
    const source = read(path);
    const modules = lambdaModuleBlocks(source);
    assert.ok(modules.length > 0, `${path} must contain Lambda modules`);
    for (const block of modules) {
      assert.match(block, /vpc_subnet_ids\s+=/, `${path} has a Lambda without VPC placement`);
      assert.match(
        block,
        /vpc_security_group_ids\s+=/,
        `${path} has a Lambda without VPC security groups`,
      );
    }

    const lambdaRoles = [
      ...new Set(
        modules.flatMap((block) =>
          [...block.matchAll(/lambda_role\s+= aws_iam_role\.([^.]+)\.arn/g)].map(
            (match) => match[1],
          ),
        ),
      ),
    ].toSorted();
    const vpcRoles = [
      ...new Set(
        resourceBlocks(source, 'aws_iam_role_policy_attachment')
          .filter(({ body }) => body.includes('AWSLambdaVPCAccessExecutionRole'))
          .flatMap(({ body }) =>
            [...body.matchAll(/role\s+= aws_iam_role\.([^.]+)\.name/g)].map((match) => match[1]),
          ),
      ),
    ].toSorted();
    assert.deepEqual(
      lambdaRoles.filter((role) => !vpcRoles.includes(role)),
      [],
      `${path} must grant VPC permissions to every custom Lambda role`,
    );
  }

  const lambdaMain = read('terraform/modules/api/lambda/main.tf');
  assert.match(
    lambdaMain,
    /enable_public_egress\s+= contains\(\["public-egress", "all"\], var\.lambda_vpc_scope\)/,
  );

  // The deployment summary prints the NAT addresses for every scope: with
  // "required", source-control, trackers and the AgentCore runtime use them.
  const deploy = read('scripts/deploy-terraform.sh');
  assert.match(deploy, /nat_ips="\$\(tf_output_value nat_egress_public_ips json /);
  assert.doesNotMatch(deploy, /"\$lambda_vpc_scope" == "public-egress"/);
});

test('every Lambda module log group expires its events', () => {
  const paths = readdirSync(join(root, 'terraform/modules'), { recursive: true })
    .filter((path) => path.endsWith('.tf'))
    .map((path) => `terraform/modules/${path}`);
  const missing = paths.flatMap((path) =>
    lambdaModuleBlocks(read(path))
      .filter(
        (block) =>
          !/^\s*cloudwatch_logs_retention_in_days\s+= var\.environment == "prod" \? 30 : 7$/m.test(
            block,
          ),
      )
      .map((block) => `${path}: ${block.match(/^module "([^"]+)"/)[1]}`),
  );
  assert.ok(paths.length > 0);
  assert.deepEqual(missing, [], 'Lambda modules without a log retention period');
});

test('VPC flow logs are opt-in and wired to the networking module', () => {
  const variables = read('terraform/variables.tf');
  assert.match(variables, /variable "enable_vpc_flow_logs" \{[^}]*\bdefault\s+= false\n/);
  assert.match(
    read('terraform/modules/networking/variables.tf'),
    /variable "enable_vpc_flow_logs" \{[^}]*\bdefault\s+= false\n/,
  );
  assert.match(
    moduleBlock(read('terraform/main.tf'), 'networking'),
    /enable_vpc_flow_logs\s+= var\.enable_vpc_flow_logs/,
  );
  // New managed installations start from the example tfvars.
  assert.match(
    read('terraform/environments/dev.tfvars.example'),
    /^enable_vpc_flow_logs\s+= false$/m,
  );
});

test('optional WAF protects CloudFront, API Gateway, and Cognito', () => {
  const variables = read('terraform/variables.tf');
  assert.match(variables, /variable "enable_waf"[\s\S]*?default\s+= false/);

  const waf = read('terraform/modules/security/waf/main.tf');
  assert.match(
    waf,
    /resource "aws_wafv2_web_acl" "cloudfront"[\s\S]*?provider = aws\.us_east_1[\s\S]*?scope\s+= "CLOUDFRONT"/,
  );
  assert.match(waf, /resource "aws_wafv2_web_acl" "regional"[\s\S]*?scope\s+= "REGIONAL"/);
  for (const group of [
    'AWSManagedRulesAmazonIpReputationList',
    'AWSManagedRulesCommonRuleSet',
    'AWSManagedRulesKnownBadInputsRuleSet',
  ]) {
    assert.ok(waf.includes(group), `missing WAF managed rule group ${group}`);
  }
  assert.match(waf, /resource "aws_wafv2_ip_set" "cloudfront_allowlist"/);

  const rootMain = read('terraform/main.tf');
  assert.match(
    moduleBlock(rootMain, 'waf'),
    /source\s+= "\.\/modules\/security\/waf"[\s\S]*?aws\.us_east_1 = aws\.us_east_1[\s\S]*?enabled\s+= var\.enable_waf/,
  );
  assert.match(moduleBlock(rootMain, 'auth'), /waf_enabled\s+= var\.enable_waf/);
  assert.match(moduleBlock(rootMain, 'api'), /waf_enabled\s+= var\.enable_waf/);
  assert.match(variables, /variable "waf_api_rate_limit"[\s\S]*?default\s+= 2000\n/);
  assert.match(variables, /variable "waf_api_rate_limit_action"[\s\S]*?default\s+= "count"\n/);
  assert.match(moduleBlock(rootMain, 'waf'), /api_rate_limit\s+= var\.waf_api_rate_limit\n/);
  assert.match(
    moduleBlock(rootMain, 'waf'),
    /api_rate_limit_action\s+= var\.waf_api_rate_limit_action\n/,
  );
  assert.match(
    moduleBlock(rootMain, 'waf'),
    /allowed_ipv4_cidrs\s+= var\.waf_allowed_ipv4_cidrs\n/,
  );
  const wafPreconditions = resourceBlocks(rootMain, 'terraform_data').find(
    (block) => block.name === 'waf_preconditions',
  )?.body;
  assert.ok(wafPreconditions, 'missing terraform_data.waf_preconditions');
  assert.match(
    wafPreconditions,
    /condition\s+= var\.enable_waf \|\| length\(var\.waf_allowed_ipv4_cidrs\) == 0\n/,
  );
  assert.match(
    wafPreconditions,
    /condition\s+= var\.enable_waf \|\| var\.waf_api_rate_limit_action != "block"\n/,
  );
  assert.match(
    moduleBlock(rootMain, 'waf'),
    /cloudfront_origin_secret\s+= module\.frontend\.cloudfront_origin_secret/,
  );
  assert.match(moduleBlock(rootMain, 'api'), /web_acl_arn\s+= module\.waf\.regional_web_acl_arn/);
  assert.match(moduleBlock(rootMain, 'auth'), /web_acl_arn\s+= module\.waf\.regional_web_acl_arn/);
  assert.equal(
    [...waf.matchAll(/^resource "aws_wafv2_web_acl" "/gm)].length,
    2,
    'WAF must retain only the CloudFront ACL and shared regional ACL',
  );

  const frontend = read('terraform/modules/frontend/main.tf');
  assert.match(
    frontend,
    /resource "aws_cloudfront_distribution" "frontend" \{[\s\S]*?web_acl_id = var\.web_acl_arn/,
  );

  const api = read('terraform/modules/api/main.tf');
  assert.match(
    api,
    /resource "aws_api_gateway_resource" "api" \{[\s\S]*?parent_id\s+= aws_api_gateway_rest_api\.main\.root_resource_id[\s\S]*?path_part\s+= "api"/,
  );
  assert.match(
    api,
    /resource "aws_wafv2_web_acl_association" "stage"[\s\S]*?count = var\.waf_enabled \? 1 : 0[\s\S]*?aws_api_gateway_stage\.main\.arn/,
  );

  const auth = read('terraform/modules/auth/main.tf');
  assert.match(
    auth,
    /resource "aws_wafv2_web_acl_association" "user_pool"[\s\S]*?count = var\.waf_enabled \? 1 : 0[\s\S]*?aws_cognito_user_pool\.main\.arn/,
  );

  const example = read('terraform/environments/dev.tfvars.example');
  assert.match(example, /^enable_waf\s+= false$/m);
});

test('Azure Repos connection requests reach the Lambda under the frontend /api prefix', () => {
  const routes = read('terraform/modules/api/routes.tf');
  const provider = resourceBlocks(routes, 'aws_api_gateway_resource').find(
    ({ name }) => name === 'azure_devops',
  );
  assert.match(provider.body, /parent_id\s+= aws_api_gateway_resource\.api\.id/);
  assert.match(provider.body, /path_part\s+= "azure-devops"/);

  const callbackPost = resourceBlocks(routes, 'aws_api_gateway_method').find(
    ({ name }) => name === 'azure_devops_callback_post',
  );
  assert.ok(callbackPost, 'the frontend posts long Entra codes to the public callback');
  assert.match(
    callbackPost.body,
    /resource_id\s+= aws_api_gateway_resource\.azure_devops_callback\.id/,
  );
  assert.match(callbackPost.body, /http_method\s+= "POST"/);
  assert.match(callbackPost.body, /authorization\s+= "NONE"/);

  const deployment = read('terraform/modules/api/main.tf');
  assert.match(deployment, /aws_api_gateway_integration\.azure_devops_callback_post\.id,/);
  assert.match(deployment, /aws_api_gateway_resource\.azure_devops\.parent_id,/);
  assert.doesNotMatch(deployment, /aws_api_gateway_resource\.azure_devops\.path\b/);

  const permission = resourceBlocks(routes, 'aws_lambda_permission').find(
    ({ name }) => name === 'azure_devops',
  );
  assert.equal(
    permission.body.match(/source_arn\s+= "([^"]+)"/)?.[1],
    '${aws_api_gateway_rest_api.main.execution_arn}/*/*',
  );
});

test('the frontend distribution sends security headers with the application shell', () => {
  const frontend = read('terraform/modules/frontend/main.tf');
  assert.match(
    frontend,
    /data "aws_cloudfront_response_headers_policy" "security_headers" \{\s*name = "Managed-SecurityHeadersPolicy"\s*\}/,
  );
  assert.match(
    frontend,
    /default_cache_behavior \{[\s\S]*?response_headers_policy_id = data\.aws_cloudfront_response_headers_policy\.security_headers\.id[\s\S]*?function_association \{/,
  );
});

test('DynamoDB CMK access covers deployment and every runtime caller', () => {
  const runtimePolicy = read('terraform/modules/security/dynamodb-kms-runtime-access/main.tf');
  for (const action of [
    'kms:DescribeKey',
    'kms:Decrypt',
    'kms:Encrypt',
    'kms:ReEncrypt*',
    'kms:GenerateDataKey*',
    'kms:CreateGrant',
  ]) {
    assert.ok(runtimePolicy.includes(`"${action}"`), `missing KMS action ${action}`);
  }
  assert.match(runtimePolicy, /Resource\s+= var\.kms_key_arn/);
  assert.match(runtimePolicy, /"kms:ViaService"\s+= "dynamodb\.\*\.\$\{var\.dns_suffix\}"/);
  assert.match(runtimePolicy, /"kms:GrantIsForAWSResource"\s+= "true"/);

  for (const path of [
    'terraform/modules/api/lambda/main.tf',
    'terraform/modules/realtime/lambda.tf',
    'terraform/modules/compute/managed-environments/main.tf',
    'terraform/modules/compute/agentcore/main.tf',
    'terraform/modules/realtime/yjs-server/scaling.tf',
  ]) {
    // The AgentCore module splits its roles across files; its KMS map lives in
    // main.tf but optional Lambda roles are declared beside their Lambdas.
    const source =
      path === 'terraform/modules/compute/agentcore/main.tf'
        ? ['main.tf', 'mcp-gateway.tf', 'engine-data.tf']
            .map((file) => read(`terraform/modules/compute/agentcore/${file}`))
            .join('\n')
            .replaceAll('[0]', '')
        : path === 'terraform/modules/api/lambda/main.tf'
          ? [
              'main.tf',
              'membership.tf',
              'notifications.tf',
              'notification-settings.tf',
              'notification-ingest.tf',
              'notification-delivery.tf',
              'user-access-cleanup.tf',
            ]
              .map((file) => read(`terraform/modules/api/lambda/${file}`))
              .join('\n')
          : read(path);
    assert.deepEqual(
      kmsAuthorizedRoles(source),
      dynamodbCallerRoles(source),
      `${path} must authorize every role whose policy calls DynamoDB`,
    );
  }

  const rootMain = read('terraform/main.tf');
  for (const moduleName of [
    'lambda',
    'realtime',
    'agentcore',
    'managed_environments',
    'yjs_server',
  ]) {
    assert.match(moduleBlock(rootMain, moduleName), /kms_key_arn\s+= var\.kms_key_arn/);
  }
  // Standalone workers now also read the encrypted canonical access table.
  const yjsScaling = read('terraform/modules/realtime/yjs-server/scaling.tf');
  assert.match(
    moduleBlock(yjsScaling, 'dynamodb_kms_runtime_access'),
    /kms_key_arn\s+= var\.kms_key_arn/,
  );

  const prerequisites = read('docs/getting-started/prerequisites.md');
  assert.match(prerequisites, /deployment principal needs `kms:DescribeKey`/);
  assert.match(prerequisites, /`kms:CreateGrant` additionally restricted/);
  assert.match(prerequisites, /service-principal grant to DynamoDB alone is not sufficient/);
});

test('legacy history readers have membership table, KMS and migration deployment wiring', () => {
  const source = read('terraform/modules/api/lambda/main.tf');
  const membership = read('terraform/modules/api/lambda/membership.tf');
  const readers = membership.match(/\bmembership_readers\s*=\s*\{[^}]*\}/)?.[0];
  assert.ok(readers, 'membership reader role map is missing');
  const readerRoles = [...readers.matchAll(/aws_iam_role\.([^.]+)\.id/g)].map((match) => match[1]);
  const kmsRoles = kmsAuthorizedRoles(source);
  // Each Lambda deploys the zip of a lambda-package call, which names the workspace.
  const packageWorkspaces = Object.fromEntries(
    [
      ...source.matchAll(
        /^module "([^"]+)" \{\n\s*source\s*=\s*"\.\.\/\.\.\/lambda-package"\n\s*source_dir\s*=\s*"lambda\/([^"]+)"/gm,
      ),
    ].map(([, name, workspace]) => [name, workspace]),
  );
  let checked = 0;
  for (const block of lambdaModuleBlocks(source)) {
    const packageName = block.match(/local_existing_package\s*=\s*module\.([a-z0-9_]+)\.filename/);
    const workspace = packageWorkspaces[packageName?.[1]];
    if (!workspace || !read(`lambda/${workspace}/index.js`).includes('authorizeLegacy')) continue;
    const role = block.match(/lambda_role\s*=\s*aws_iam_role\.([^.]+)\.arn/)?.[1];
    assert.ok(readerRoles.includes(role), `${workspace}: ${role} needs membership read access`);
    assert.ok(kmsRoles.includes(role), `${workspace}: ${role} needs DynamoDB KMS access`);
    assert.match(block, /ACCESS_TABLE\s*=\s*var\.access_table_name/, workspace);
    assert.match(block, /depends_on\s*=\s*\[aws_lambda_invocation\.membership_copy\]/, workspace);
    checked++;
  }
  assert.equal(checked, 10, 'all legacy Lambda workspaces in this module must be checked');
});

test('membership cutover reports source differences after deployment and defers graph cleanup', () => {
  const source = read('terraform/membership.tf');
  const invocations = resourceBlocks(source, 'aws_lambda_invocation');
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].name, 'membership_report');
  assert.match(invocations[0].body, /action\s*=\s*"report"/);
  assert.match(invocations[0].body, /depends_on\s*=\s*\[module\.lambda,\s*module\.api\]/);
  assert.doesNotMatch(source, /action\s*=\s*"cleanup"/);
});

test('teardown covers every protected data store and cannot automate production', () => {
  const protectedResources = [
    ['terraform/modules/data/dynamodb/main.tf', 'module.dynamodb'],
    ['terraform/modules/git/main.tf', 'module.git'],
    ['terraform/modules/compute/agentcore/main.tf', 'module.agentcore'],
  ]
    .flatMap(([path, moduleAddress]) =>
      resourceBlocks(read(path), 'aws_dynamodb_table')
        .filter(({ body }) => body.includes('deletion_protection_enabled'))
        .map(({ name }) => `${moduleAddress}.aws_dynamodb_table.${name}`),
    )
    .concat(
      'module.neptune.aws_neptune_cluster.main',
      ...resourceBlocks(read('terraform/modules/auth/main.tf'), 'aws_cognito_user_pool')
        .filter(({ body }) => body.includes('deletion_protection'))
        .map(({ name }) => `module.auth.aws_cognito_user_pool.${name}`),
    )
    .toSorted();
  assert.ok(protectedResources.includes('module.auth.aws_cognito_user_pool.main'));

  const destroy = read('scripts/destroy.sh');
  const teardownTargets = [...destroy.matchAll(/^\s+-target=([^\s]+)$/gm)]
    .map((match) => match[1])
    .toSorted();
  assert.deepEqual(teardownTargets, protectedResources);
  assert.doesNotMatch(destroy, /cp "\$TF_DIR\/variables\.tf"/);
  assert.match(
    destroy,
    /terraform -chdir="\$TF_DIR" console[\s\S]*?-var-file="\$TFVARS_FILE"[\s\S]*?-var="deletion_protection=false"/,
  );
  assert.match(destroy, /unset TF_CLI_ARGS_console TF_CLI_ARGS_plan TF_CLI_ARGS_destroy/);
  assert.match(destroy, /STATE_RESOURCES="\$\(terraform -chdir="\$TF_DIR" state list\)"/);
  assert.match(
    destroy,
    /grep -Fqx "\$address"[\s\S]*?EXISTING_PROTECTION_TARGETS\+=\("\$target"\)/,
  );
  assert.match(
    destroy,
    /terraform -chdir="\$TF_DIR" plan[\s\S]*?"\$\{EXISTING_PROTECTION_TARGETS\[@\]\}"/,
  );
  assert.match(destroy, /--deletion-protection-only/);
  assert.match(
    destroy,
    /terraform -chdir="\$TF_DIR" apply \$\{TF_COLOR_ARGS\[@\]\+"\$\{TF_COLOR_ARGS\[@\]\}"\} -auto-approve "\$PREPARATION_PLAN"/,
  );

  const installer = read('scripts/install.sh');
  assert.match(installer, /destroy_command\(\)[\s\S]*?\[\[ "\$ENVIRONMENT" == "prod" \]\]/);
});

test('the AgentCore runtime role cannot assume roles', () => {
  const agentcore = read('terraform/modules/compute/agentcore/main.tf');
  const runtimes = resourceBlocks(agentcore, 'awscc_bedrockagentcore_runtime');
  assert.ok(runtimes.length > 0, 'missing awscc_bedrockagentcore_runtime');
  for (const { body, name } of runtimes) {
    assert.match(body, /role_arn\s+= aws_iam_role\.agentcore\.arn/, `${name} runtime role`);
  }

  const runtimePolicy = resourceBlocks(agentcore, 'aws_iam_role_policy').find(
    ({ name }) => name === 'agentcore',
  );
  assert.ok(runtimePolicy, 'missing aws_iam_role_policy "agentcore"');
  assert.match(runtimePolicy.body, /role\s+= aws_iam_role\.agentcore\.id/);
  // An explicit identity-policy Deny outranks any Allow later attached to the runtime role.
  assert.match(
    runtimePolicy.body,
    /\{\s*(?:#[^\n]*\n\s*)*Effect\s+= "Deny"\s+Action\s+= \["sts:AssumeRole"\]\s+Resource\s+= "\*"\s*\}/,
  );
});

test('VPC Block Public Access exclusions are opt-in and scoped to the private and NAT subnets', () => {
  const rootVariables = read('terraform/variables.tf');
  assert.match(
    rootVariables,
    /variable "vpc_block_public_access_exclusion"[\s\S]*?default\s+= false/,
  );

  const networking = read('terraform/modules/networking/main.tf');
  const exclusions = Object.fromEntries(
    resourceBlocks(networking, 'aws_vpc_block_public_access_exclusion').map(({ name, body }) => [
      name,
      body,
    ]),
  );
  assert.deepEqual(Object.keys(exclusions).toSorted(), ['nat', 'private']);
  for (const body of Object.values(exclusions)) assert.doesNotMatch(body, /vpc_id/);

  const { private: privateExclusion, nat: natExclusion } = exclusions;
  // One exclusion per private subnet, created or existing.
  assert.match(
    privateExclusion,
    /count\s+= var\.vpc_block_public_access_exclusion \? length\(local\.private_subnet_ids\) : 0/,
  );
  assert.match(privateExclusion, /subnet_id\s+= local\.private_subnet_ids\[count\.index\]/);
  assert.match(
    networking,
    /private_subnet_ids\s+= local\.create_vpc \? aws_subnet\.private\[\*\]\.id : var\.existing_private_subnet_ids/,
  );
  assert.match(privateExclusion, /internet_gateway_exclusion_mode = "allow-bidirectional"/);

  // Bidirectional mode also blocks the NAT gateways: their subnets get an
  // egress-only exclusion, never a bidirectional one.
  assert.match(
    natExclusion,
    /count\s+= var\.vpc_block_public_access_exclusion \? length\(aws_nat_gateway\.main\) : 0/,
  );
  assert.match(natExclusion, /subnet_id\s+= aws_nat_gateway\.main\[count\.index\]\.subnet_id/);
  assert.match(natExclusion, /internet_gateway_exclusion_mode = "allow-egress"/);

  // The VPC origin attaches to the ALB and the Yjs task pulls its image through
  // NAT, so the ALB subnets must wait for both exclusions.
  const outputs = read('terraform/modules/networking/outputs.tf');
  const originOutput = outputs.match(/output "vpc_origin_subnet_ids" \{[\s\S]*?^\}/m)?.[0];
  assert.ok(originOutput, 'missing output "vpc_origin_subnet_ids"');
  assert.match(originOutput, /aws_vpc_block_public_access_exclusion\.private/);
  assert.match(originOutput, /aws_vpc_block_public_access_exclusion\.nat/);
  const rootMain = read('terraform/main.tf');
  assert.match(
    moduleBlock(rootMain, 'yjs_server'),
    /private_subnet_ids\s+= module\.networking\.vpc_origin_subnet_ids/,
  );

  const example = read('terraform/environments/dev.tfvars.example');
  assert.match(example, /^vpc_block_public_access_exclusion = false$/m);
});

test('runtime grant enforcement is a separate, engine-data-gated broker rollout flag', () => {
  const rootVariables = read('terraform/variables.tf');
  assert.match(rootVariables, /variable "enforce_runtime_grants"[\s\S]*?default\s+= false/);

  const rootMain = read('terraform/main.tf');
  const [precondition] = resourceBlocks(rootMain, 'terraform_data').filter(
    ({ name }) => name === 'runtime_grant_preconditions',
  );
  assert.ok(precondition, 'missing terraform_data "runtime_grant_preconditions"');
  assert.match(precondition.body, /count\s+= var\.enforce_runtime_grants \? 1 : 0/);
  assert.match(precondition.body, /condition\s+= var\.enable_engine_data\s/);
  assert.match(
    moduleBlock(rootMain, 'lambda'),
    /enforce_runtime_grants\s+= var\.enforce_runtime_grants/,
  );

  const broker = moduleBlock(
    read('terraform/modules/api/lambda/main.tf'),
    'credential_broker_lambda',
  );
  assert.match(
    broker,
    /var\.enable_engine_data && var\.enforce_runtime_grants \? \{\s*RUNTIME_GRANTS_ENFORCED = "true"\s*\}/,
  );
  assert.equal(count(broker, /RUNTIME_GRANTS_ENFORCED/g), 1);
});
