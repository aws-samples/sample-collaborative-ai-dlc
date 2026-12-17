import { z } from 'zod';

const id = z.string().min(1).max(512);
const relativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.includes('\\') &&
      !value.includes('\0') &&
      !value.split('/').includes('..'),
  );
const evidenceLimit = 1000;
const summaryLimit = 'Implements '.length + evidenceLimit * (512 + 2);

export const CODE_FILE_BATCH = z.strictObject({
  repository: id,
  commitRef: id,
  stageInstanceId: id.nullable().optional(),
  unitSlug: id.nullable().optional(),
  files: z
    .array(
      z.strictObject({
        filePath: relativePath,
        fileKind: z.enum(['implementation', 'test', 'configuration', 'documentation']).optional(),
        traceabilitySource: z.enum(['git', 'aidlc-traceability']).optional(),
        summary: z.string().max(summaryLimit).optional(),
        evidenceIds: z.array(id).max(evidenceLimit).optional(),
      }),
    )
    .max(5000),
});
