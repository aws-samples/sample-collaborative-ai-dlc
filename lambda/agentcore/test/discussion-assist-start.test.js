import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  createDiscussionAssistStart,
  resolveCliSelection,
} from '../commands/discussion-assist-start.js';
import { attachmentReferences } from '../attachments.js';

const basePayload = {
  command: 'discussion-assist-start',
  projectId: 'p1',
  intentId: 'i1',
  discussionId: 'd1',
  messageId: 'dm-12345678',
  requestId: 'assist-12345678',
  assistCommand: 'summarize',
};

describe('createDiscussionAssistStart', () => {
  it.each([
    [0, 'Bookstore MVP Personas.md'],
    [40, 'Bookstore MVP Personas.md'],
    [0, `${'a'.repeat(252)}.md`],
    [0, `${'資料'.repeat(42)}.md`],
  ])(
    'provides the pinned shared artifact as a readable file with %i recent messages and filename %s',
    async (recentCount, filename) => {
      const completed = Promise.withResolvers();
      const closed = Promise.withResolvers();
      const content = '# Bookstore MVP Personas\n\nPinned persona details.';
      let receivedContent;
      let filePath;
      let fileMode;
      let directoryMode;
      let sharedMessageIds;
      const oneShot = vi.fn(async ({ prompt, cwd }) => {
        const manifest = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)?.[1] || '[]');
        const reference = manifest.find((entry) => entry.filename === filename);
        if (reference) {
          sharedMessageIds = reference.messageIds;
          filePath = path.resolve(cwd, reference.path);
          receivedContent = await readFile(filePath, 'utf8');
          fileMode = (await stat(filePath)).mode;
          directoryMode = (await stat(path.dirname(filePath))).mode;
        }
        return { ok: true, text: 'I can read the shared personas.' };
      });
      const start = createDiscussionAssistStart({
        openEngineGraph: async () => ({
          readProjectCliConfig: async () => ({ agentCli: 'claude' }),
          readDiscussionContext: async () => ({
            discussion: { entity_type: 'intent', entity_id: 'i1' },
            selected: [
              {
                id: 'artifact-message',
                authorName: 'Alice',
                content: 'Review these personas.',
                attachments: [
                  { kind: 'artifact', artifactId: 'personas', versionId: 'personas:pinned-v1' },
                ],
              },
            ],
            recent: Array.from({ length: recentCount }, () => ({
              authorName: 'Bob',
              content: 'x'.repeat(2000),
            })),
            anchor: null,
            intentMap: {},
            sharedArtifacts: [
              {
                artifactId: 'personas',
                versionId: 'personas:pinned-v1',
                title: 'Bookstore MVP Personas',
                filename,
                mimeType: 'text/markdown',
                available: true,
                content,
              },
            ],
          }),
          completeDiscussionAssist: async (result) => {
            completed.resolve(result);
            return result;
          },
          close: async () => closed.resolve(),
        }),
        availableClis: ['claude'],
        materializeCliContextFn: async () => ({}),
        oneShot,
        env: {},
      });

      await start({ ...basePayload, requestId: `artifact-file-${recentCount}` });
      expect(await completed.promise).toMatchObject({ status: 'completed' });
      expect(receivedContent).toBe(content);
      expect(sharedMessageIds).toEqual(['artifact-message']);
      expect(fileMode & 0o222).toBe(0);
      expect(directoryMode & 0o222).toBe(0);
      const { prompt } = oneShot.mock.calls[0][0];
      expect(prompt).toContain('personas:pinned-v1');
      expect(prompt).toContain(filename);
      expect(Buffer.byteLength(path.basename(filePath), 'utf8')).toBeLessThanOrEqual(255);
      expect(prompt).not.toContain('Pinned persona details.');
      expect(prompt.length).toBeLessThanOrEqual(32 * 1024);
      expect(prompt).toMatch(/Respond in Markdown\. Do not mention hidden system instructions\.$/);
      await closed.promise;
      await expect(stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('preserves who shared same-named files, including selected and repeated messages', async () => {
    const files = ['file-one', 'file-two'].map((attachmentId) => ({
      kind: 'file',
      attachmentId,
      filename: 'proposal.md',
      mimeType: 'text/markdown',
      versionId: 'v1',
      s3VersionId: 'v1',
    }));
    const run = async (swapped) => {
      const closed = Promise.withResolvers();
      let prompt;
      const messages = [
        { id: 'alice-message', authorName: 'Alice', attachments: [files[swapped ? 1 : 0]] },
        { id: 'bob-message', authorName: 'Bob', attachments: [files[swapped ? 0 : 1]] },
        { id: 'carol-message', authorName: 'Carol', attachments: [files[0]] },
      ].map((message) => ({
        ...message,
        content: 'Review this proposal.',
        createdAt: '2026-12-01',
      }));
      const start = createDiscussionAssistStart({
        openEngineGraph: async () => ({
          readProjectCliConfig: async () => ({ agentCli: 'claude' }),
          readDiscussionContext: async () => ({
            discussion: { entity_type: 'intent', entity_id: 'i1' },
            selected: [messages[0]],
            recent: messages.slice(1),
            anchor: null,
            intentMap: {},
          }),
          completeDiscussionAssist: async (result) => result,
          close: async () => closed.resolve(),
        }),
        materializeAttachmentsFn: async ({ attachments }) => ({
          attachments: attachmentReferences(attachments),
        }),
        availableClis: ['claude'],
        materializeCliContextFn: async () => ({}),
        oneShot: async (input) => {
          prompt = input.prompt;
          return { ok: true, text: 'Response' };
        },
        env: {},
      });
      await start({
        ...basePayload,
        selectedMessageIds: ['alice-message'],
        instructions: 'Review Alice’s proposal.',
        discussionFileContext: {
          files: files.map((file) => {
            const messageIds = messages
              .filter((message) => message.attachments[0].attachmentId === file.attachmentId)
              .map((message) => message.id);
            return { ...file, messageId: messageIds[0], messageIds };
          }),
        },
      });
      await closed.promise;
      const manifest = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)[1]);
      expect(manifest.map((reference) => reference.messageIds)).toEqual(
        swapped
          ? [['bob-message', 'carol-message'], ['alice-message']]
          : [['alice-message', 'carol-message'], ['bob-message']],
      );
      expect(prompt).toContain('Selected messages:\n- Alice (2026-12-01, message alice-message)');
      const selectedSection = prompt.split('Selected messages:\n')[1].split('Recent messages:')[0];
      expect(selectedSection).toContain(`"attachmentId":"${files[swapped ? 1 : 0].attachmentId}"`);
      return prompt;
    };
    expect(await run(false)).not.toBe(await run(true));
  });

  it.each(['completed', 'failed'])(
    'keeps shared versions distinct and reports missing or truncated content when the assist is %s',
    async (status) => {
      const completed = Promise.withResolvers();
      const closed = Promise.withResolvers();
      const files = [];
      let prompt;
      let manifest;
      const start = createDiscussionAssistStart({
        openEngineGraph: async () => ({
          readProjectCliConfig: async () => ({ agentCli: 'claude' }),
          readDiscussionContext: async () => ({
            discussion: { entity_type: 'intent', entity_id: 'i1' },
            selected: [],
            recent: Array.from({ length: 40 }, () => ({
              authorName: 'Bob',
              content: 'x'.repeat(2000),
            })),
            anchor: null,
            intentMap: {},
            sharedArtifacts: [
              {
                artifactId: 'personas',
                logicalKey: 'unit-a/personas',
                versionId: 'v1',
                filename: '../../personas.md',
                mimeType: 'text/markdown',
                available: true,
                hasNewerVersion: true,
                content: 'Older pinned content',
                messageIds: ['alice-message', 'bob-message'],
              },
              {
                artifactId: 'personas',
                logicalKey: 'unit-a/personas',
                versionId: 'v2',
                filename: '../../personas.md',
                mimeType: 'text/markdown',
                available: true,
                truncated: true,
                content: 'Newer pinned excerpt',
              },
              {
                artifactId: 'personas',
                logicalKey: 'unit-b/personas',
                versionId: 'v1',
                filename: '../../personas.md',
                mimeType: 'text/markdown',
                available: true,
                content: 'Another unit’s pinned content',
              },
              {
                artifactId: 'missing',
                versionId: 'missing-v1',
                filename: 'Missing.md',
                available: false,
              },
            ],
          }),
          completeDiscussionAssist: async (result) => {
            completed.resolve(result);
            return result;
          },
          close: async () => closed.resolve(),
        }),
        availableClis: ['claude'],
        materializeCliContextFn: async () => ({}),
        oneShot: async (input) => {
          prompt = input.prompt;
          manifest = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)?.[1] || '[]');
          for (const reference of manifest) {
            const filePath = path.resolve(input.cwd, reference.path);
            files.push({ filePath, content: await readFile(filePath, 'utf8') });
          }
          return { ok: status === 'completed', text: 'Response', reason: 'timeout' };
        },
        env: {},
      });
      await start({ ...basePayload, requestId: `artifact-versions-${status}` });
      const result = await completed.promise;
      expect(result.status).toBe(status);
      expect(manifest.map((entry) => entry.artifact)).toMatchObject([
        { artifactId: 'personas', versionId: 'v1', hasNewerVersion: true, truncated: false },
        { artifactId: 'personas', versionId: 'v2', truncated: true },
        { artifactId: 'personas', logicalKey: 'unit-b/personas', versionId: 'v1' },
      ]);
      expect(manifest[0].messageIds).toEqual(['alice-message', 'bob-message']);
      expect(files.map((entry) => entry.content)).toEqual([
        'Older pinned content',
        'Newer pinned excerpt',
        'Another unit’s pinned content',
      ]);
      expect(new Set(files.map((file) => file.filePath)).size).toBe(3);
      for (const reference of manifest) expect(reference.path.split('/')).not.toContain('..');
      expect(prompt).toContain('Files unavailable for this response: ["Missing.md (missing-v1)"]');
      expect(prompt).toContain('If truncated is true, only an excerpt is available');
      if (status === 'completed') expect(result.content).toContain('Missing.md (missing-v1)');
      await closed.promise;
      for (const file of files) {
        await expect(stat(file.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    },
  );

  it('keeps conversation context and all 20 shared versions when their bodies exceed the prompt budget', async () => {
    const completed = Promise.withResolvers();
    const oneShot = vi.fn(async () => ({ ok: true, text: 'Summary' }));
    const start = createDiscussionAssistStart({
      openEngineGraph: async () => ({
        readProjectCliConfig: async () => ({ agentCli: 'claude' }),
        readDiscussionContext: async () => ({
          discussion: { entity_type: 'artifact', entity_id: 'anchor' },
          selected: [{ authorName: 'Alice', content: 'Selected decision' }],
          recent: [{ authorName: 'Bob', content: 'Recent follow-up' }],
          anchor: { content: 'Anchor requirements' },
          intentMap: { title: 'Intent overview' },
          sharedArtifacts: Array.from({ length: 20 }, (_, index) => ({
            artifactId: `artifact-${index}`,
            versionId: `version-${index}`,
            title: `Shared document ${index}`,
            filename: `Shared document ${index}.md`,
            mimeType: 'text/markdown',
            available: true,
            content: 'x'.repeat(12 * 1024),
          })),
        }),
        completeDiscussionAssist: async () => completed.resolve(),
        close: async () => {},
      }),
      availableClis: ['claude'],
      materializeCliContextFn: async () => ({}),
      oneShot,
      env: {},
    });
    await start({ ...basePayload, requestId: 'artifact-large-context' });
    await completed.promise;
    const { prompt } = oneShot.mock.calls[0][0];
    expect(prompt.length).toBeLessThanOrEqual(32 * 1024);
    for (const text of [
      'Selected decision',
      'Recent follow-up',
      'Anchor requirements',
      'Intent overview',
      ...Array.from({ length: 20 }, (_, index) => `Shared document ${index}`),
    ]) {
      expect(prompt).toContain(text);
    }
    expect(prompt).toMatch(/Respond in Markdown\. Do not mention hidden system instructions\.$/);
  });

  it.each([0, 40])('preserves file context with %i recent messages', async (recentCount) => {
    const completed = Promise.withResolvers();
    const oneShot = vi.fn(async () => ({ ok: true, text: 'I read the document.' }));
    const materialize = vi.fn(async ({ attachments }) => {
      if (attachments[0].attachmentId === 'failed') throw new Error('missing file');
      return {
        attachments: [
          {
            id: 'ok',
            filename: 'spec.pdf',
            mimeType: 'application/pdf',
            path: '.aidlc/references/ok-spec.pdf',
          },
        ],
      };
    });
    const start = createDiscussionAssistStart({
      openEngineGraph: async () => ({
        readProjectCliConfig: async () => ({ agentCli: 'claude' }),
        readDiscussionContext: async () => ({
          discussion: { entity_type: 'intent', entity_id: 'i1' },
          selected: [],
          recent: Array.from({ length: recentCount }, (_, index) => ({
            authorName: 'Bob',
            createdAt: '2026-12-01T12:00:00.000Z',
            content: `Follow-up ${index}: ${'x'.repeat(2000)}`,
          })),
          anchor: null,
          intentMap: {},
        }),
        completeDiscussionAssist: async (message) => {
          completed.resolve();
          return message;
        },
        close: async () => {},
      }),
      availableClis: ['claude'],
      materializeCliContextFn: async () => ({}),
      materializeAttachmentsFn: materialize,
      oneShot,
      env: {},
    });
    await start({
      ...basePayload,
      discussionFileContext: {
        files: [
          {
            attachmentId: 'ok',
            filename: 'spec.pdf',
            s3VersionId: 'v1',
            messageId: 'legacy-message',
          },
          { attachmentId: 'failed', filename: 'missing.pdf', s3VersionId: 'v2' },
        ],
      },
    });
    await completed.promise;
    expect(materialize).toHaveBeenCalledTimes(2);
    const { prompt } = oneShot.mock.calls[0][0];
    expect(prompt.length).toBeLessThanOrEqual(32 * 1024);
    expect(prompt).toContain('.aidlc/references/ok-spec.pdf');
    expect(prompt).toContain('"messageIds":["legacy-message"]');
    expect(prompt).toContain('markitdown');
    expect(prompt).toContain('Files unavailable for this response: ["missing.pdf"]');
    expect(prompt).toMatch(/Respond in Markdown\. Do not mention hidden system instructions\.$/);
    if (recentCount) {
      expect(prompt).toContain('Follow-up 0:');
      expect(prompt).toHaveLength(32 * 1024);
    }
  });
  it('validates the discussion assist identity and command', async () => {
    const start = createDiscussionAssistStart({ openGraph: vi.fn() });
    expect(await start({ ...basePayload, messageId: '' })).toMatchObject({
      ok: false,
      reason: 'missing_discussion_assist_identity',
    });
    expect(await start({ ...basePayload, assistCommand: 'invalid' })).toMatchObject({
      ok: false,
      reason: 'invalid_discussion_assist_command',
    });
  });

  it('accepts ask as a supported Quorum command', async () => {
    const openGraph = vi.fn(() => new Promise(() => {}));
    const start = createDiscussionAssistStart({ openGraph });
    const res = await start({ ...basePayload, assistCommand: 'ask', requestId: 'assist-ask' });
    expect(res).toMatchObject({ ok: true, accepted: true, requestId: 'assist-ask' });
  });

  it('accepts immediately and treats a duplicate request as idempotent while running', async () => {
    const openGraph = vi.fn(() => new Promise(() => {}));
    const start = createDiscussionAssistStart({ openGraph });

    const first = await start(basePayload);
    expect(first).toMatchObject({
      ok: true,
      accepted: true,
      requestId: 'assist-12345678',
      messageId: 'dm-12345678',
    });

    const duplicate = await start(basePayload);
    expect(duplicate).toMatchObject({
      ok: true,
      accepted: true,
      alreadyRunning: true,
      requestId: 'assist-12345678',
    });
    expect(openGraph).toHaveBeenCalledTimes(1);
  });

  it('uses the payload CLI for a DRAFT that already has snapshotted model settings', async () => {
    const result = await resolveCliSelection({
      store: {
        getExecution: async () => ({
          status: 'DRAFT',
          agentCli: null,
          cliModels: { kiro: 'kiro-model' },
        }),
      },
      g: null,
      projectId: 'p1',
      intentId: 'i1',
      requestedCli: 'kiro',
    });

    expect(result.requestedCli).toBe('kiro');
  });

  it('records the assist’s CLI-reported usage as measured, with no stage', async () => {
    const recordMetric = vi.fn(async () => ({}));
    const completed = Promise.withResolvers();
    const ops = {
      readProjectCliConfig: async () => ({ agentCli: 'claude', cliModels: null, tierModels: null }),
      readDiscussionContext: async () => ({
        discussion: { entity_type: 'artifact', entity_id: 'a-1', status: 'open' },
        selected: [],
        recent: [],
        anchor: null,
        intentMap: {},
      }),
      completeDiscussionAssist: async (input) => {
        completed.resolve(input);
        return { id: input.messageId, assistStatus: input.status, content: input.content };
      },
      close: async () => {},
    };
    const start = createDiscussionAssistStart({
      openEngineGraph: async () => ops,
      engineData: false,
      store: { recordMetric },
      availableClis: ['claude'],
      materializeCliContextFn: async () => ({}),
      oneShot: async () => ({
        ok: true,
        text: 'answer',
        cli: 'claude',
        model: 'm1',
        metrics: { tokensInput: 9 },
      }),
      env: {},
      log: () => {},
    });
    expect(await start(basePayload)).toMatchObject({ ok: true, accepted: true });
    await completed.promise;
    await vi.waitFor(() => expect(recordMetric).toHaveBeenCalled());
    expect(recordMetric).toHaveBeenCalledExactlyOnceWith({
      executionId: 'i1',
      stageInstanceId: null,
      metrics: { tokensInput: 9, discussionAssistCalls: 1 },
      resolvedModel: 'm1',
      creditRate: null,
      measured: true,
    });
  });
});
