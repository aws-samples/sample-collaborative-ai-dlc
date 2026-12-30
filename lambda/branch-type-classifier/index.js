// The branch type classifier Lambda. It has one internal action and no API
// route: the intent orchestrator invokes it Lambda to Lambda, and IAM decides
// who may. It reads attachments of the intent from the artifacts bucket and
// calls Amazon Bedrock with its own role; it holds no key and no secret, and
// reads and writes no database. The rules are in classifier.js.
import { Logger } from '@aws-lambda-powertools/logger';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { modelAliasOverrides } from '../shared/bedrock-models.js';
import { createClassifier } from './classifier.js';

const logger = new Logger({ persistentKeys: { component: 'branch-type-classifier' } });

const bedrockRegion = (env) => env.BEDROCK_REGION || env.AWS_REGION;

// The whole size of an object, from the range S3 answered with.
const totalBytesOf = (object, read) => {
  const total = /\/(\d+)$/.exec(object.ContentRange ?? '')?.[1];
  return total ? Number(total) : read;
};

export const createHandler = ({ s3, bedrock, env = process.env, log = logger, ...limits }) => {
  const classify = createClassifier({
    // One byte more than the limit is asked for, so that an object beyond the
    // limit shows even where the answer names no whole size.
    readObject: async ({ key, versionId, maxBytes, signal }) => {
      const object = await s3.send(
        new GetObjectCommand({
          Bucket: env.ARTIFACTS_BUCKET,
          Key: key,
          VersionId: versionId,
          Range: `bytes=0-${maxBytes}`,
        }),
        { abortSignal: signal },
      );
      if (object.VersionId !== versionId) {
        throw Object.assign(new Error('Another version was read'), { name: 'VersionMismatch' });
      }
      const bytes = await object.Body.transformToByteArray();
      return { bytes, totalBytes: totalBytesOf(object, bytes.length) };
    },
    // One call. The client does not retry either (maxAttempts below).
    askModel: async ({ modelId, instruction, content, maxTokens, signal }) => {
      const response = await bedrock.send(
        new ConverseCommand({
          modelId,
          system: [{ text: instruction }],
          messages: [{ role: 'user', content }],
          inferenceConfig: { maxTokens },
        }),
        { abortSignal: signal },
      );
      return (response.output?.message?.content ?? [])
        .map((block) => (typeof block?.text === 'string' ? block.text : ''))
        .join('');
    },
    region: bedrockRegion(env),
    aliasOverrides: modelAliasOverrides(env.AIDLC_MODEL_ALIASES),
    logger: log,
    ...limits,
  });
  return async (event, context) => {
    if (context) log.addContext?.(context);
    return classify(event);
  };
};

export const handler = createHandler({
  s3: new S3Client({}),
  bedrock: new BedrockRuntimeClient({ region: bedrockRegion(process.env), maxAttempts: 1 }),
});
