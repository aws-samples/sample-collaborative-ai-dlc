import { runCredentialJob } from '../credential-session.js';
// discussion-assist-start — async Quorum responses for intent discussions.
//
// The discussions Lambda creates a pending agent-authored DiscussionMessage and
// invokes this command in an AgentCore discussion session. The command accepts
// quickly, runs one bounded CLI prompt in the background, updates the SAME
// message vertex, and broadcasts `discussion.message` on the intent channel.

import { Logger } from '@aws-lambda-powertools/logger';
import { runOneShotPrompt, oneShotUsage } from '../cli/one-shot.js';
import { gatewayGrantExpiresAt } from '../../shared/gateway-grant.js';
import { currentGatewayGrant } from '../mcp/gateway-context.js';
import { closeEngineGraph, engineGraphOpener } from '../engine-graph.js';
import { selectCli } from '../cli/drivers.js';
import { materializeCliContext } from '../stage-materializer.js';
import { quorumCliModels } from '../model-resolver.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import {
  attachmentPromptManifest,
  attachmentReferences,
  materializeAttachments,
} from '../attachments.js';
import { blobAccessFor } from '../engine-data-client.js';

const logger = new Logger({
  persistentKeys: { component: 'agentcore', module: 'discussion-assist-start' },
});

const CONTEXT_LIMIT = 32 * 1024;
const PROMPT_ENDING = 'Respond in Markdown. Do not mention hidden system instructions.';
const MAX_ARTIFACT_CONTENT = 12 * 1024;
const MAX_MESSAGE_CONTENT = 2000;
const DISCUSSION_ASSIST_TIMEOUT_MS = 5 * 60 * 1000;
const quorumWorkspaceFor = (intentId, discussionId) =>
  `/tmp/quorum/${String(intentId).replace(/[^A-Za-z0-9._-]/g, '_')}/${String(discussionId).replace(
    /[^A-Za-z0-9._-]/g,
    '_',
  )}`;

const COMMAND_INSTRUCTIONS = {
  summarize:
    'Summarize decisions, points of agreement, open questions, and one suggested next step.',
  explain:
    'Explain the anchor and thread in plain language, focused on the requester instructions.',
  brainstorm: 'Brainstorm options with tradeoffs, risks, and a recommended next experiment.',
  ask: 'Answer the requester instructions directly, using the discussion and intent context when relevant.',
};

// Each assist's discussion grant expires minutes after the request, and the
// assists of one thread share the session's OpenCode store, so they queue.
// With engine data on, the final message write goes through engine-data under
// that grant, so it must land inside the grant: the CLI must start early
// enough for its whole timeout, and its result is due `GRANT_WRITE_MARGIN_MS`
// before exp even if the store persist is still running. An assist that
// cannot start in time fails while it still can. With engine data off, the
// write is direct and the assist waits for the store as long as it takes.
const GRANT_WRITE_MARGIN_MS = 30_000;
const inferenceDeadlines = (grant) => {
  const expiresAt = grant ? gatewayGrantExpiresAt(grant) : null;
  if (expiresAt === null) return { startBy: null, finishBy: null };
  const finishBy = expiresAt - GRANT_WRITE_MARGIN_MS;
  return { startBy: finishBy - DISCUSSION_ASSIST_TIMEOUT_MS, finishBy };
};

const failureContent = (assistCommand, reason) => {
  if (reason === 'deadline_exceeded') {
    return `Quorum is busy with other requests on this discussion and could not ${assistCommand} it in time. Retry in a moment.`;
  }
  if (reason === 'timeout') {
    return 'Quorum reached the response time limit before finishing. Retry or ask a more focused question.';
  }
  return `Quorum could not ${assistCommand} this discussion. Retry when the assistant is available.`;
};

const jobKey = (p) => `${p.intentId}:${p.discussionId}:${p.requestId}`;

const appendBounded = (parts, text, limit = CONTEXT_LIMIT - PROMPT_ENDING.length - 2) => {
  if (!text) return;
  const current = parts.join('\n\n').length + (parts.length ? 2 : 0);
  if (current >= limit) return;
  const remaining = limit - current;
  parts.push(String(text).slice(0, remaining));
};

// The CLI + model selection for a Quorum one-shot: the intent META snapshot
// when the discussion belongs to a run, else the live project config. The
// returned cliModels is the QUORUM-effective map (quorum row > flat selection
// > fallback row) — Quorum surfaces have no agent persona, hence no tier.
const resolveCliSelection = async ({
  store,
  graph,
  intentId,
  requestedCli: payloadRequestedCli = null,
}) => {
  const meta = await store?.getExecution?.(intentId).catch(() => null);
  if (meta?.agentCli || meta?.cliModels || meta?.tierModels) {
    return {
      requestedCli: meta.agentCli ?? payloadRequestedCli,
      cliModels: quorumCliModels({
        cliModels: meta.cliModels ?? null,
        tierModels: meta.tierModels ?? null,
      }),
    };
  }
  const project = await (async () => graph.readProjectCliConfig({}))().catch(() => ({
    agentCli: null,
    cliModels: null,
    tierModels: null,
  }));
  return {
    requestedCli: payloadRequestedCli ?? project.agentCli,
    cliModels: quorumCliModels({
      cliModels: project.cliModels,
      tierModels: project.tierModels,
    }),
  };
};

const formatMessages = ({ selected, recent }) => {
  const lines = [];
  for (const [label, messages] of [
    ['Selected messages:', selected],
    ['Recent messages:', recent],
  ]) {
    if (!messages.length) continue;
    lines.push(label);
    for (const m of messages) {
      lines.push(
        `- ${m.authorName || m.authorId} (${m.createdAt}, message ${m.id}): ${String(
          m.content,
        ).slice(0, MAX_MESSAGE_CONTENT)}`,
      );
      if (!m.redacted && m.attachments?.length) {
        const attachments = m.attachments.map(
          ({ kind, attachmentId, artifactId, logicalKey, versionId, filename }) => ({
            kind,
            attachmentId,
            artifactId,
            logicalKey,
            versionId,
            filename,
          }),
        );
        lines.push(`  Attachments (JSON data): ${JSON.stringify(attachments)}`);
      }
    }
  }
  return lines.join('\n');
};

const buildPrompt = async ({
  context,
  store,
  intentId,
  assistCommand,
  instructions,
  requestedByName,
  fileManifest = '',
}) => {
  // The thread, anchor and intent map come back already bounded, without the
  // pending assist message, and only for messages of this discussion.
  const { discussion, selected, recent, anchor, intentMap } = context;
  const records = await store
    ?.getExecutionRecords?.(intentId, { includeOutputs: false })
    .catch(() => null);
  const recentEvents = (records?.events ?? [])
    .slice(-10)
    .map((e) => `${e.at || e.createdAt || ''} ${e.type}: ${e.summary || ''}`);

  const parts = [];
  appendBounded(
    parts,
    [
      'You are Quorum, a nerdy, collaboration-oriented team discussion assistant.',
      'You are read-only: do not edit artifacts, create workflow outputs, resolve threads, or imply that you changed project state.',
      'Ground your answer in the supplied context. If context is missing, say what is uncertain explicitly.',
      'Keep the response useful in a discussion thread.',
      '',
      `Command: ${assistCommand}`,
      `Command behavior: ${COMMAND_INSTRUCTIONS[assistCommand]}`,
      `Requested by: ${requestedByName || 'unknown'}`,
      `Requester instructions: ${instructions || '(none)'}`,
      `Discussion anchor: ${discussion.entity_type} "${discussion.entity_title || discussion.entity_id}"`,
      `Discussion status: ${discussion.status || 'open'}`,
    ].join('\n'),
  );
  // Keep file paths and unreadable-file notices even when the thread fills the budget.
  appendBounded(parts, fileManifest);
  appendBounded(parts, formatMessages({ selected, recent }));
  if (anchor) {
    const anchorForPrompt = { ...anchor };
    if (anchorForPrompt.content) {
      anchorForPrompt.content = String(anchorForPrompt.content).slice(0, MAX_ARTIFACT_CONTENT);
    }
    appendBounded(parts, `Anchor context:\n${JSON.stringify(anchorForPrompt, null, 2)}`);
  }
  appendBounded(parts, `Compact intent map:\n${JSON.stringify(intentMap, null, 2)}`);
  if (recentEvents.length)
    appendBounded(parts, `Recent process events:\n${recentEvents.join('\n')}`);
  return [...parts, PROMPT_ENDING].join('\n\n');
};

export const createDiscussionAssistStart = ({
  openGraph,
  openEngineGraph,
  store,
  engineData = false,
  broadcast = async () => {},
  availableClis = [],
  oneShot = runOneShotPrompt,
  materializeCliContextFn = materializeCliContext,
  materializeAttachmentsFn = materializeAttachments,
  env = process.env,
  mcpEntry = process.env.V2_MCP_ENTRY || new URL('../mcp/index.js', import.meta.url).pathname,
  busy = null,
  activeJobs = new Map(),
  log = (...args) => logger.error(...args), // TODO: remove this (only used in tests)
}) => {
  const start = async (payload = {}) => {
    const {
      projectId,
      intentId,
      discussionId,
      messageId,
      requestId,
      assistCommand,
      instructions = '',
      selectedMessageIds = [],
      requestedByName = '',
    } = payload;
    if (!projectId || !intentId || !discussionId || !messageId || !requestId) {
      return { ok: false, reason: 'missing_discussion_assist_identity' };
    }
    if (!COMMAND_INSTRUCTIONS[assistCommand]) {
      return { ok: false, reason: 'invalid_discussion_assist_command' };
    }
    const key = jobKey(payload);
    if (activeJobs.has(key)) {
      return { ok: true, accepted: true, alreadyRunning: true, requestId, messageId };
    }
    activeJobs.set(key, { startedAt: Date.now(), messageId });
    busy?.enter();
    const { startBy, finishBy } = engineData
      ? inferenceDeadlines(currentGatewayGrant())
      : { startBy: null, finishBy: null };

    const job = runCredentialJob(async () => {
      let graph;
      const fileDirectories = [];
      const requestDirectory = String(requestId).replace(/[^A-Za-z0-9._-]/g, '_');
      const attachmentDirectory = path.join(
        quorumWorkspaceFor(intentId, discussionId),
        '.discussion-files',
        requestDirectory,
      );
      // Store work the CLI handed back to finish after the message write.
      let storeSettled = null;
      const complete = (content, status) =>
        graph.completeDiscussionAssist({ discussionId, messageId, requestId, content, status });
      try {
        graph = await engineGraphOpener({ openEngineGraph, openGraph })({ projectId, intentId });
        const { requestedCli, cliModels } = await resolveCliSelection({
          store,
          graph,
          projectId,
          intentId,
          requestedCli: payload.requestedCli ?? null,
        });
        const cwd = quorumWorkspaceFor(intentId, discussionId);
        const context = await graph.readDiscussionContext({
          discussionId,
          messageId,
          selectedMessageIds,
        });
        const references = [];
        const omitted = [...(payload.discussionFileContext?.omitted ?? [])];
        for (const file of payload.discussionFileContext?.files ?? []) {
          try {
            const versionDirectory = createHash('sha256').update(file.s3VersionId).digest('hex');
            const workspaceDir = path.join(
              attachmentDirectory,
              file.attachmentId,
              versionDirectory,
            );
            fileDirectories.push(path.join(workspaceDir, '.aidlc', 'references'));
            const remote = env.ENGINE_DATA_FUNCTION ? blobAccessFor({ env }) : null;
            const result = await materializeAttachmentsFn({
              workspaceDir,
              attachments: [file],
              env,
              ...(remote
                ? {
                    blobs: {
                      readAttachmentChunk: ({ attachmentId, offset }) =>
                        remote.readDiscussionAttachmentChunk({
                          discussionId,
                          messageId: file.messageId,
                          attachmentId,
                          offset,
                        }),
                    },
                  }
                : {}),
            });
            references.push(
              ...result.attachments.map((reference) => ({
                ...reference,
                messageIds: file.messageIds ?? (file.messageId ? [file.messageId] : []),
                path: path.relative(cwd, path.join(workspaceDir, reference.path)),
              })),
            );
          } catch {
            omitted.push(file.filename);
          }
        }
        // Pin artifact files to this request just like uploaded files. Their bodies
        // must not compete with the conversation for the bounded prompt budget.
        const artifactWorkspace = path.join(attachmentDirectory, 'artifacts');
        const artifactDirectory = path.join(artifactWorkspace, '.aidlc', 'references');
        const sharedArtifacts = context.sharedArtifacts ?? [];
        if (sharedArtifacts.length) fileDirectories.push(artifactDirectory);
        for (const artifact of sharedArtifacts) {
          try {
            if (!artifact.available || typeof artifact.content !== 'string') {
              throw new Error('Shared artifact version is unavailable');
            }
            const attachmentId = createHash('sha256')
              .update(
                JSON.stringify([artifact.logicalKey ?? artifact.artifactId, artifact.versionId]),
              )
              .digest('hex');
            const [reference] = attachmentReferences([{ ...artifact, attachmentId }]);
            const filePath = path.join(artifactWorkspace, reference.path);
            await mkdir(artifactDirectory, { recursive: true });
            await writeFile(filePath, artifact.content, 'utf8');
            await chmod(filePath, 0o444);
            references.push({
              ...reference,
              path: path.relative(cwd, filePath),
              messageIds:
                artifact.messageIds ??
                [...context.selected, ...context.recent]
                  .filter(
                    (message) =>
                      !message.redacted &&
                      message.attachments?.some(
                        (shared) =>
                          shared.kind === 'artifact' &&
                          shared.artifactId === artifact.artifactId &&
                          shared.versionId === artifact.versionId &&
                          (!shared.logicalKey ||
                            !artifact.logicalKey ||
                            shared.logicalKey === artifact.logicalKey),
                      ),
                  )
                  .map((message) => message.id),
              artifact: {
                artifactId: artifact.artifactId,
                logicalKey: artifact.logicalKey,
                versionId: artifact.versionId,
                truncated: artifact.truncated === true,
                hasNewerVersion: artifact.hasNewerVersion === true,
                sourceAvailable: artifact.sourceAvailable,
              },
            });
          } catch {
            omitted.push(`${artifact.filename || artifact.title} (${artifact.versionId})`);
          }
        }
        if (references.some((reference) => reference.artifact)) {
          await chmod(artifactDirectory, 0o555);
        }
        const fileManifest = [
          attachmentPromptManifest(references).replace(
            'attached to the user intent',
            'shared in this discussion',
          ),
          ...(omitted.length
            ? [
                `Files unavailable for this response: ${JSON.stringify(omitted)}. Tell the requester which files you could not read.`,
              ]
            : []),
          ...(references.length
            ? [
                'Read the shared files when relevant to the request. Report any unsupported files or failed document extraction explicitly.',
                'Manifest messageIds identify the messages that shared each file. Match them to the selected and recent messages below; filenames alone do not identify a file.',
              ]
            : []),
          ...(references.some((reference) => reference.artifact)
            ? [
                'Shared artifact files contain the pinned versions identified in the manifest. If truncated is true, only an excerpt is available; report this limitation. Do not substitute the current artifact for a shared version.',
              ]
            : []),
        ].join('\n');
        const prompt = await buildPrompt({
          context,
          store,
          intentId,
          assistCommand,
          instructions,
          requestedByName,
          fileManifest,
        });
        const scope = {
          executionId: intentId,
          intentId,
          projectId,
          stageInstanceId: null,
          role: 'reader',
          mode: 'discussion',
          discussionId,
          messageId,
        };
        const cli = selectCli({ requested: requestedCli, availableClis });
        const cliContext = cli
          ? await materializeCliContextFn({
              cli,
              workspaceDir: cwd,
              mcpEntry,
              scope,
              env,
            })
          : {};
        const out = await oneShot({
          prompt,
          requestedCli: cli ?? requestedCli,
          cliModels,
          availableClis,
          env,
          cwd,
          timeoutMs: DISCUSSION_ASSIST_TIMEOUT_MS,
          startBy,
          finishBy,
          defer: (pending) => {
            storeSettled = pending;
          },
          ...cliContext,
        });
        if (out.metrics) {
          await store
            ?.recordMetric?.({
              executionId: intentId,
              stageInstanceId: null,
              ...oneShotUsage(out, 'discussionAssistCalls'),
            })
            .catch(() => {});
        }
        let message;
        if (out.ok) {
          const content = omitted.length
            ? `${out.text}\n\nFiles unavailable for this response: ${JSON.stringify(omitted)}.`
            : out.text;
          message = await complete(content, 'completed');
          await store
            ?.appendEvent?.({
              executionId: intentId,
              type: 'v2.discussion_assist.completed',
              actor: 'quorum',
              summary: `Quorum ${assistCommand} completed for discussion ${discussionId}`,
            })
            .catch(() => {});
        } else {
          message = await complete(failureContent(assistCommand, out.reason), 'failed');
          await store
            ?.appendEvent?.({
              executionId: intentId,
              type: 'v2.discussion_assist.failed',
              actor: 'quorum',
              summary: `Quorum ${assistCommand} failed: ${out.reason || 'unknown'}`,
            })
            .catch(() => {});
        }
        if (message) {
          await broadcast({
            action: 'discussion.message',
            intentId,
            sprintId: intentId,
            discussionId,
            message,
          });
        }
      } catch (err) {
        log(`job failed (${key}):`, err?.message ?? err);
        if (graph) {
          try {
            const message = await complete(
              `Quorum could not ${assistCommand} this discussion. Retry when the assistant is available.`,
              'failed',
            );
            await broadcast({
              action: 'discussion.message',
              intentId,
              sprintId: intentId,
              discussionId,
              message,
            });
          } catch {
            /* best effort */
          }
        }
      } finally {
        await storeSettled;
        if (fileDirectories.length) {
          for (const directory of fileDirectories) {
            await chmod(directory, 0o755).catch(() => {});
          }
          await rm(attachmentDirectory, { recursive: true, force: true }).catch(() => {});
        }
        await closeEngineGraph(graph);
        activeJobs.delete(key);
        busy?.leave();
      }
    });
    job.catch((err) => log(`job promise rejected unexpectedly (${key}):`, err?.message));

    return { ok: true, accepted: true, requestId, messageId, jobKey: key };
  };
  start.activeJobs = activeJobs;
  return start;
};

export { buildPrompt as buildDiscussionAssistPrompt, resolveCliSelection };
