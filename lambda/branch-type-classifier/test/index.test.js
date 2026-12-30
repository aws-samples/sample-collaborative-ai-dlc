// The Lambda entry point: how it reads an attachment from S3 and how it asks
// the model through Amazon Bedrock Converse. The two SDK clients are replaced
// by objects that record what is sent.
import { describe, expect, it, vi } from 'vitest';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { INSTRUCTION, LIMITS, TEXT_READ_BYTES } from '../classifier.js';
import { createHandler } from '../index.js';

const PREFIX = 'intent-attachments/committed/intent-1/';
const bytesOf = (value) => new TextEncoder().encode(value);

const event = (attachments = []) => ({
  action: 'classify-branch-type',
  executionId: 'exec-1',
  intentId: 'intent-1',
  title: 'Add a login screen',
  description: 'People sign in with a password.',
  scope: 'feature',
  attachments,
});

const attachment = (name, overrides = {}) => ({
  s3Key: `${PREFIX}${name}`,
  s3VersionId: 'version-1',
  filename: name,
  size: 5,
  ...overrides,
});

const world = ({ object = {}, answer = [{ text: 'feat' }], env = {} } = {}) => {
  const s3 = {
    send: vi.fn(async () => ({
      VersionId: 'version-1',
      ContentRange: 'bytes 0-4/5',
      Body: { transformToByteArray: async () => bytesOf('hello') },
      ...object,
    })),
  };
  const bedrock = {
    send: vi.fn(async () =>
      typeof answer === 'function' ? answer() : { output: { message: { content: answer } } },
    ),
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), addContext: vi.fn() };
  const handler = createHandler({
    s3,
    bedrock,
    log,
    env: { ARTIFACTS_BUCKET: 'artifacts', BEDROCK_REGION: 'eu-central-1', ...env },
  });
  return { handler, s3, bedrock, log };
};

describe('branch type classifier handler', () => {
  it('reads an attachment by key and version, one byte beyond the limit', async () => {
    const { handler, s3, bedrock } = world();

    const result = await handler(event([attachment('a.txt')]));

    expect(result).toEqual({ ok: true, type: 'feat', inputCut: false });
    expect(s3.send).toHaveBeenCalledTimes(1);
    const [command, options] = s3.send.mock.calls[0];
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({
      Bucket: 'artifacts',
      Key: `${PREFIX}a.txt`,
      VersionId: 'version-1',
      Range: `bytes=0-${TEXT_READ_BYTES}`,
    });
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    expect(bedrock.send.mock.calls[0][0].input.messages[0].content.at(-1)).toEqual({
      text: 'Content of attached file 1:\nhello',
    });
  });

  it('asks the model once through Converse, with the instruction apart from the data', async () => {
    const { handler, bedrock } = world({ answer: [{ text: ' fix' }, { text: '\n' }] });

    const result = await handler(event());

    expect(result).toEqual({ ok: true, type: 'fix', inputCut: false });
    expect(bedrock.send).toHaveBeenCalledTimes(1);
    const [command, options] = bedrock.send.mock.calls[0];
    expect(command).toBeInstanceOf(ConverseCommand);
    expect(command.input).toEqual({
      modelId: 'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
      system: [{ text: INSTRUCTION }],
      messages: [
        {
          role: 'user',
          content: [
            { text: 'Title:\nAdd a login screen' },
            { text: 'Description:\nPeople sign in with a password.' },
            { text: 'Scope:\nfeature' },
          ],
        },
      ],
      inferenceConfig: { maxTokens: LIMITS.answerTokens },
    });
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('passes a document and an image as bytes', async () => {
    const { handler, bedrock } = world();

    await handler(event([attachment('a.pdf'), attachment('b.png')]));

    const content = bedrock.send.mock.calls[0][0].input.messages[0].content;
    expect(content.slice(4)).toEqual([
      { text: 'Attached file 1:' },
      { document: { format: 'pdf', name: 'attached file 1', source: { bytes: bytesOf('hello') } } },
      { text: 'Attached file 2:' },
      { image: { format: 'png', source: { bytes: bytesOf('hello') } } },
    ]);
  });

  it('takes the region and the alias override from the environment', async () => {
    const override = world({
      env: {
        AIDLC_MODEL_ALIASES: JSON.stringify({
          haiku: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
        }),
      },
    });
    await override.handler(event());
    expect(override.bedrock.send.mock.calls[0][0].input.modelId).toBe(
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    );

    const deploymentRegion = world({ env: { BEDROCK_REGION: '', AWS_REGION: 'us-west-2' } });
    await deploymentRegion.handler(event());
    expect(deploymentRegion.bedrock.send.mock.calls[0][0].input.modelId).toBe(
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    );

    const unreadable = world({ env: { AIDLC_MODEL_ALIASES: '{not json' } });
    await unreadable.handler(event());
    expect(unreadable.bedrock.send.mock.calls[0][0].input.modelId).toBe(
      'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
  });

  it('passes the name only when S3 answers with another version', async () => {
    const { handler, bedrock, log } = world({ object: { VersionId: 'version-2' } });

    const result = await handler(event([attachment('a.txt')]));

    expect(result).toEqual({ ok: true, type: 'feat', inputCut: true });
    expect(bedrock.send.mock.calls[0][0].input.messages[0].content).toHaveLength(4);
    expect(log.info).toHaveBeenCalledWith(
      'branch type input cut',
      expect.objectContaining({ unread: 1, readErrors: ['VersionMismatch'] }),
    );
  });

  it('takes the whole size from the range S3 answers with', async () => {
    const { handler, bedrock, log } = world({
      object: { ContentRange: `bytes 0-4/${LIMITS.imageBytes + 1}` },
    });

    const result = await handler(event([attachment('a.png')]));

    expect(result.inputCut).toBe(true);
    expect(bedrock.send.mock.calls[0][0].input.messages[0].content).toHaveLength(4);
    expect(log.info).toHaveBeenCalledWith(
      'branch type input cut',
      expect.objectContaining({ nameOnly: 1 }),
    );
  });

  it('takes the bytes read as the whole size when S3 names none', async () => {
    const { handler } = world({ object: { ContentRange: undefined } });

    expect(await handler(event([attachment('a.png')]))).toEqual({
      ok: true,
      type: 'feat',
      inputCut: false,
    });
  });

  it('passes the name only when S3 refuses the read', async () => {
    const { handler, s3, bedrock, log } = world();
    s3.send.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));

    const result = await handler(event([attachment('a.txt')]));

    expect(result).toEqual({ ok: true, type: 'feat', inputCut: true });
    expect(bedrock.send).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      'branch type input cut',
      expect.objectContaining({ readErrors: ['AccessDenied'] }),
    );
  });

  it('answers the reason when Bedrock refuses the call, and does not call again', async () => {
    const { handler, bedrock } = world({
      answer: () => {
        throw Object.assign(new Error('not authorized'), {
          name: 'AccessDeniedException',
          $metadata: { httpStatusCode: 403 },
        });
      },
    });

    expect(await handler(event())).toEqual({ ok: false, reason: 'denied', inputCut: false });
    expect(bedrock.send).toHaveBeenCalledTimes(1);
  });

  it.each([[{}], [{ output: {} }], [{ output: { message: { content: [{ toolUse: {} }] } } }]])(
    'rejects the answer %j that holds no text',
    async (response) => {
      const { handler } = world({ answer: () => response });

      expect(await handler(event())).toEqual({ ok: false, reason: 'rejected', inputCut: false });
    },
  );

  it('refuses a request that is not its action without calling S3 or Bedrock', async () => {
    const { handler, s3, bedrock } = world();

    expect(await handler({ action: 'operate', attachments: [attachment('a.txt')] })).toEqual({
      ok: false,
      reason: 'failed',
      inputCut: false,
    });
    expect(s3.send).not.toHaveBeenCalled();
    expect(bedrock.send).not.toHaveBeenCalled();
  });

  it('adds the Lambda context to the log', async () => {
    const { handler, log } = world();
    const context = { awsRequestId: 'request-1' };

    await handler(event(), context);

    expect(log.addContext).toHaveBeenCalledWith(context);
  });
});
