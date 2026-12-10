// The files of a native intent in its workspace (native-references.js): the
// attachments of the intent and the files of every accepted answer, as prepare
// and every turn put them there, and what a turn is told of them. The fetch is
// the real one (attachments.js) with a stand-in for the bucket; the workspace
// is a temporary directory.
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { materializeAttachments } from '../attachments.js';
import { nativeReferences, placeNativeReferences } from '../native-references.js';

const GATE_ONE = 'gate-1';
const GATE_TWO = '12345678-1234-1234-1234-123456789abc';
const GATE_OPEN = 'gate-3';
const NOT_A_DIRECTORY = {
  reason: 'native_workspace_invalid',
  detail: 'The place of the attachments is not a directory',
};
const NOT_A_WORKSPACE = {
  reason: 'native_workspace_invalid',
  detail: 'The native workspace is not a directory',
};

let root;
let workspace;
let references;
beforeEach(async () => {
  // As the system names it: a temporary directory can lie behind a link.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'native-references-')));
  workspace = path.join(root, 'spaces', 'p1', 'intents', 'i1');
  references = path.join(workspace, '.aidlc', 'references');
  await mkdir(workspace, { recursive: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // The files are placed read-only, the directory included.
  await chmod(references, 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// A file as the row holds it once it is committed: an attachment of the
// intent, or with `humanTaskId` and `questionIndex` the file of an answer.
const committed = (attachmentId, filename, mimeType, over = {}) => ({
  attachmentId,
  filename,
  mimeType,
  s3Key: `intent-attachments/committed/i1/${attachmentId}${path.extname(filename)}`,
  s3VersionId: `version-of-${attachmentId}`,
  uploadedBy: 'member-1',
  uploadedAt: '2026-12-09T10:00:00.000Z',
  ...over,
});
const contract = committed('a1', 'contract.md', 'text/markdown');
const schema = committed('b1', 'schema.md', 'text/markdown', {
  humanTaskId: GATE_ONE,
  questionIndex: 1,
});
const sketch = committed('b2', 'load test (final).png', 'image/png', {
  humanTaskId: GATE_TWO,
  questionIndex: null,
});
// Uploaded for a question that is still open, and not sent with an answer:
// one that was committed for its gate, and one that is still an upload.
const draft = committed('c1', 'draft.md', 'text/markdown', {
  humanTaskId: GATE_OPEN,
  questionIndex: 0,
});
const upload = {
  attachmentId: 'd1',
  filename: 'upload.md',
  mimeType: 'text/markdown',
  s3Key: 'intent-attachments/staging/i1/d1.md',
  humanTaskId: GATE_OPEN,
  questionIndex: 0,
};
const BYTES = {
  a1: Buffer.from('# The contract\n\nGET /health answers 200.\n'),
  b1: Buffer.from('create table health (checked_at timestamptz);\n'),
  // Not text: every byte has to arrive as it is.
  b2: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]),
  c1: Buffer.from('a draft that was not sent\n'),
  d1: Buffer.from('an upload that was not finished\n'),
};

// A stand-in for the bucket of the attachments: it holds every object of the
// files above, also of those that were not sent, and records what it is asked.
// `without` names files whose object it does not have.
const bucketOf = ({ without = [] } = {}) => {
  const asked = [];
  const objects = new Map(
    [contract, schema, sketch, draft, upload]
      .filter((file) => !without.includes(file))
      .map((file) => [`${file.s3Key}@${file.s3VersionId}`, BYTES[file.attachmentId]]),
  );
  return {
    asked,
    keys: () => asked.map(({ Key }) => Key),
    client: {
      send: async ({ input }) => {
        asked.push(input);
        const body = objects.get(`${input.Key}@${input.VersionId}`);
        if (!body) {
          throw Object.assign(new Error('The specified version does not exist.'), {
            name: 'NoSuchVersion',
          });
        }
        return { Body: { transformToByteArray: async () => body } };
      },
    },
  };
};
// The placement with the real fetch, from that bucket.
const place = (meta, bucket) =>
  placeNativeReferences({
    meta,
    workspace,
    root,
    materializeAttachments: (args) =>
      materializeAttachments({ ...args, bucket: 'artifacts', client: bucket.client, env: {} }),
  });

const placed = async () => (await readdir(references)).toSorted();
const manifest = async () =>
  JSON.parse(await readFile(path.join(references, 'manifest.json'), 'utf8'));
const modeOf = async (file) => (await stat(file)).mode & 0o777;

describe('placeNativeReferences', () => {
  it('puts the file of an accepted answer into the workspace, beside the attachment of the intent', async () => {
    const meta = { attachments: [contract], answerAttachments: [schema, sketch] };
    const bucket = bucketOf();
    expect(await place(meta, bucket)).toBeNull();

    // Each file under its id and a name without a space or a bracket.
    expect(await placed()).toEqual([
      'a1-contract.md',
      'b1-schema.md',
      'b2-load_test__final_.png',
      'manifest.json',
    ]);
    // With its bytes, read-only, in a directory that is read-only as well.
    expect(await readFile(path.join(references, 'a1-contract.md'))).toEqual(BYTES.a1);
    expect(await readFile(path.join(references, 'b1-schema.md'))).toEqual(BYTES.b1);
    expect(await readFile(path.join(references, 'b2-load_test__final_.png'))).toEqual(BYTES.b2);
    for (const name of await placed()) {
      expect(await modeOf(path.join(references, name)), name).toBe(0o444);
    }
    expect(await modeOf(references)).toBe(0o555);

    // The manifest lists them: the file of an answer with its gate, and with
    // its question, or `null` for one that came with the whole answer.
    expect(await manifest()).toEqual({
      attachments: [
        {
          id: 'a1',
          filename: 'contract.md',
          mimeType: 'text/markdown',
          path: '.aidlc/references/a1-contract.md',
        },
        {
          id: 'b1',
          filename: 'schema.md',
          mimeType: 'text/markdown',
          humanTaskId: GATE_ONE,
          questionIndex: 1,
          path: '.aidlc/references/b1-schema.md',
        },
        {
          id: 'b2',
          filename: 'load test (final).png',
          mimeType: 'image/png',
          humanTaskId: GATE_TWO,
          questionIndex: null,
          path: '.aidlc/references/b2-load_test__final_.png',
        },
      ],
    });
    // Each object once, at the version the row pins: the attachments of the
    // intent first, then the files of its answers.
    expect(bucket.asked).toEqual(
      [contract, schema, sketch].map((file) => ({
        Bucket: 'artifacts',
        Key: file.s3Key,
        VersionId: file.s3VersionId,
      })),
    );
    // A turn is told of each file at the path it is at.
    for (const [index, told] of nativeReferences(meta).entries()) {
      expect(await readFile(path.join(workspace, told.path))).toEqual(
        [BYTES.a1, BYTES.b1, BYTES.b2][index],
      );
    }
  });

  it('puts the files of an intent that has no attachment of its own', async () => {
    const bucket = bucketOf();
    expect(await place({ answerAttachments: [schema] }, bucket)).toBeNull();
    expect(await placed()).toEqual(['b1-schema.md', 'manifest.json']);
    expect(await readFile(path.join(references, 'b1-schema.md'))).toEqual(BYTES.b1);
  });

  it('fetches nothing when the files are there already', async () => {
    const meta = { attachments: [contract], answerAttachments: [schema] };
    const bucket = bucketOf();
    await place(meta, bucket);
    const before = await stat(references);
    expect(bucket.asked).toHaveLength(2);

    // The row as it is read the next time: a turn after prepare, or a turn
    // after one that brought no file.
    expect(await place(structuredClone(meta), bucket)).toBeNull();
    expect(bucket.asked).toHaveLength(2);
    // The directory is the one that was there, and not one made anew.
    expect((await stat(references)).ino).toBe(before.ino);
    expect(await placed()).toEqual(['a1-contract.md', 'b1-schema.md', 'manifest.json']);
  });

  it('fetches again when an answer adds a file, and keeps the files that were there', async () => {
    const bucket = bucketOf();
    await place({ attachments: [contract], answerAttachments: [schema] }, bucket);
    const asked = bucket.asked.length;

    // The next answer brought a file of its own.
    const meta = { attachments: [contract], answerAttachments: [schema, sketch] };
    expect(await place(meta, bucket)).toBeNull();
    expect(bucket.keys().slice(asked)).toContain(sketch.s3Key);
    expect(await placed()).toEqual([
      'a1-contract.md',
      'b1-schema.md',
      'b2-load_test__final_.png',
      'manifest.json',
    ]);
    expect(await readFile(path.join(references, 'a1-contract.md'))).toEqual(BYTES.a1);
    expect(await readFile(path.join(references, 'b1-schema.md'))).toEqual(BYTES.b1);
    expect(await readFile(path.join(references, 'b2-load_test__final_.png'))).toEqual(BYTES.b2);
    expect((await manifest()).attachments.map(({ id }) => id)).toEqual(['a1', 'b1', 'b2']);
    expect(await modeOf(references)).toBe(0o555);
  });

  it('never fetches a file that was uploaded for a question and not sent with its answer', async () => {
    const meta = {
      attachments: [contract],
      answerAttachments: [schema],
      pendingGateAttachments: [draft],
      pendingAttachmentUploads: [upload],
    };
    const bucket = bucketOf();
    expect(await place(meta, bucket)).toBeNull();
    // The bucket has both objects, and is asked for neither.
    expect(bucket.keys()).toEqual([contract.s3Key, schema.s3Key]);
    expect(await placed()).toEqual(['a1-contract.md', 'b1-schema.md', 'manifest.json']);
    expect((await manifest()).attachments.map(({ id }) => id)).toEqual(['a1', 'b1']);
    expect(nativeReferences(meta).map((told) => told.filename)).toEqual([
      'contract.md',
      'schema.md',
    ]);

    // And a row that holds nothing else has no file at all.
    const pending = bucketOf();
    await chmod(references, 0o755);
    await rm(path.join(workspace, '.aidlc'), { recursive: true });
    expect(
      await place({ pendingGateAttachments: [draft], pendingAttachmentUploads: [upload] }, pending),
    ).toBeNull();
    expect(pending.asked).toEqual([]);
    expect(await readdir(workspace)).toEqual([]);
  });

  it.each([
    ['a row without the lists', {}],
    ['a row whose lists are empty', { attachments: [], answerAttachments: [] }],
    ['a row whose lists are no lists', { attachments: 'a1', answerAttachments: { b1: schema } }],
    ['no row', null],
  ])(
    'calls nothing for an intent without any file, and leaves a directory that is there as it is: %s',
    async (_name, meta) => {
      // What an earlier run left, as the fetch would not leave it.
      await mkdir(references, { recursive: true });
      await writeFile(path.join(references, 'left-by-a-turn.txt'), 'left');
      const bucket = bucketOf();
      const fetch = vi.fn((args) =>
        materializeAttachments({ ...args, bucket: 'artifacts', client: bucket.client, env: {} }),
      );
      expect(
        await placeNativeReferences({ meta, workspace, root, materializeAttachments: fetch }),
      ).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(bucket.asked).toEqual([]);
      expect(await readdir(references)).toEqual(['left-by-a-turn.txt']);
      expect(await readFile(path.join(references, 'left-by-a-turn.txt'), 'utf8')).toBe('left');
    },
  );

  // The runtime sees the whole storage. A link that a turn left in its
  // workspace must not lead these writes into another workspace.
  describe('with something else than a directory in the place of the files', () => {
    let theirs;
    beforeEach(async () => {
      theirs = path.join(root, 'spaces', 'p2', 'intents', 'i9', '.aidlc');
      await mkdir(path.join(theirs, 'references'), { recursive: true });
      await writeFile(path.join(theirs, 'references', 'theirs.txt'), 'theirs');
    });
    const untouched = async () => {
      expect(await readdir(theirs)).toEqual(['references']);
      expect(await readdir(path.join(theirs, 'references'))).toEqual(['theirs.txt']);
      expect(await readFile(path.join(theirs, 'references', 'theirs.txt'), 'utf8')).toBe('theirs');
    };

    it.each([
      [
        '.aidlc is a link to the directory of another workspace',
        () => symlink(theirs, path.join(workspace, '.aidlc')),
      ],
      [
        '.aidlc/references is a link to a directory outside the workspace',
        async () => {
          await mkdir(path.join(workspace, '.aidlc'));
          await symlink(path.join(theirs, 'references'), references);
        },
      ],
      [
        '.aidlc is a link that leads nowhere',
        () => symlink(path.join(root, 'not-there'), path.join(workspace, '.aidlc')),
      ],
      ['.aidlc is a file', () => writeFile(path.join(workspace, '.aidlc'), '')],
      [
        '.aidlc/references is a file',
        async () => {
          await mkdir(path.join(workspace, '.aidlc'));
          await writeFile(references, '');
        },
      ],
    ])('refuses and fetches nothing when %s', async (_name, plant) => {
      await plant();
      const before = await readdir(workspace, { recursive: true });
      const bucket = bucketOf();
      expect(await place({ attachments: [contract], answerAttachments: [schema] }, bucket)).toEqual(
        NOT_A_DIRECTORY,
      );
      expect(bucket.asked).toEqual([]);
      await untouched();
      // Nothing was made beside the link either.
      expect(await readdir(workspace, { recursive: true })).toEqual(before);
      expect(await readdir(root)).toEqual(['spaces']);
    });

    // The runtime places the files outside the scope of the workspace, and a
    // turn does so before that scope is entered: the workspace itself has to
    // be a real directory of the storage, at every level below its root.
    it.each([
      [
        'the workspace is a link to another workspace',
        async () => {
          await rm(workspace, { recursive: true });
          await symlink(path.dirname(theirs), workspace);
        },
      ],
      [
        'the directory of the intents is a link',
        async () => {
          const intents = path.dirname(workspace);
          const moved = path.join(root, 'spaces', 'p1', 'elsewhere');
          await rename(intents, moved);
          await symlink(moved, intents);
        },
      ],
    ])('refuses and fetches nothing when %s', async (_name, plant) => {
      await plant();
      const bucket = bucketOf();
      expect(await place({ attachments: [contract], answerAttachments: [schema] }, bucket)).toEqual(
        NOT_A_WORKSPACE,
      );
      expect(bucket.asked).toEqual([]);
      await untouched();
    });

    it('makes no directory where the workspace is not there', async () => {
      await rm(workspace, { recursive: true });
      const bucket = bucketOf();
      expect(await place({ answerAttachments: [schema] }, bucket)).toEqual(NOT_A_WORKSPACE);
      expect(bucket.asked).toEqual([]);
      expect(await readdir(path.dirname(workspace))).not.toContain('i1');
    });

    it('refuses for the file of an answer alone as it does for an attachment of the intent', async () => {
      await symlink(theirs, path.join(workspace, '.aidlc'));
      const bucket = bucketOf();
      expect(await place({ answerAttachments: [schema] }, bucket)).toEqual(NOT_A_DIRECTORY);
      expect(bucket.asked).toEqual([]);
      await untouched();
    });
  });

  describe('when a file cannot be fetched', () => {
    it('says so with what the fetch said, and leaves no directory half written', async () => {
      // The object of the second answer is not in the bucket.
      const bucket = bucketOf({ without: [sketch] });
      expect(
        await place({ attachments: [contract], answerAttachments: [schema, sketch] }, bucket),
      ).toEqual({
        reason: 'attachment_materialization_failed',
        detail: 'The specified version does not exist.',
      });
      // The two before it were fetched, and nothing of them is left.
      expect(bucket.keys()).toEqual([contract.s3Key, schema.s3Key, sketch.s3Key]);
      expect(await readdir(path.join(workspace, '.aidlc'))).toEqual([]);
    });

    it('keeps the files that were there before, as they were', async () => {
      const bucket = bucketOf({ without: [sketch] });
      await place({ attachments: [contract], answerAttachments: [schema] }, bucket);
      expect(
        await place({ attachments: [contract], answerAttachments: [schema, sketch] }, bucket),
      ).toMatchObject({ reason: 'attachment_materialization_failed' });
      expect(await readdir(path.join(workspace, '.aidlc'))).toEqual(['references']);
      expect(await placed()).toEqual(['a1-contract.md', 'b1-schema.md', 'manifest.json']);
      expect(await readFile(path.join(references, 'b1-schema.md'))).toEqual(BYTES.b1);
      expect((await manifest()).attachments.map(({ id }) => id)).toEqual(['a1', 'b1']);
    });

    it('says so for the file of an answer whose row holds no version of its object', async () => {
      const { s3VersionId: _, ...unpinned } = schema;
      const bucket = bucketOf();
      expect(
        await place({ attachments: [contract], answerAttachments: [unpinned] }, bucket),
      ).toEqual({
        reason: 'attachment_materialization_failed',
        detail: 'Attachment metadata is missing its immutable object version',
      });
      expect(await readdir(path.join(workspace, '.aidlc'))).toEqual([]);
    });

    it('is the fetch of the runtime unless a caller replaces it', async () => {
      // The runtime's own client is never reached: the row pins no version.
      vi.stubEnv('ENGINE_DATA_FUNCTION', '');
      const { s3VersionId: _, ...unpinned } = contract;
      expect(
        await placeNativeReferences({ meta: { attachments: [unpinned] }, workspace, root }),
      ).toEqual({
        reason: 'attachment_materialization_failed',
        detail: 'Attachment metadata is missing its immutable object version',
      });
      expect(await readdir(path.join(workspace, '.aidlc'))).toEqual([]);
    });
  });
});

describe('nativeReferences', () => {
  const meta = {
    attachments: [contract],
    answerAttachments: [schema, sketch],
    pendingGateAttachments: [draft],
    pendingAttachmentUploads: [upload],
  };
  const told = (first, second) => [
    {
      path: '.aidlc/references/a1-contract.md',
      filename: 'contract.md',
      mimeType: 'text/markdown',
      source: 'intent',
    },
    {
      path: '.aidlc/references/b1-schema.md',
      filename: 'schema.md',
      mimeType: 'text/markdown',
      source: first,
    },
    {
      path: '.aidlc/references/b2-load_test__final_.png',
      filename: 'load test (final).png',
      mimeType: 'image/png',
      source: second,
    },
  ];

  it('names each file by its path from the workspace and by what it came with', () => {
    // Nothing else of the row: no key of an object, no id of a gate or a member.
    expect(nativeReferences(meta, { repliedTo: GATE_TWO })).toStrictEqual(told('answer', 'reply'));
    expect(nativeReferences(meta, { repliedTo: GATE_ONE })).toStrictEqual(told('reply', 'answer'));
  });

  it('takes every file of the answer that is given for a file of the reply', () => {
    const second = committed('b3', 'notes.md', 'text/markdown', {
      humanTaskId: GATE_ONE,
      questionIndex: null,
    });
    expect(
      nativeReferences(
        { answerAttachments: [schema, sketch, second] },
        { repliedTo: GATE_ONE },
      ).map(({ filename, source }) => [filename, source]),
    ).toEqual([
      ['schema.md', 'reply'],
      ['load test (final).png', 'answer'],
      ['notes.md', 'reply'],
    ]);
  });

  it.each([
    ['a gate that holds none of the files', [meta, { repliedTo: 'gate-9' }]],
    ['the gate of a question that is still open', [meta, { repliedTo: GATE_OPEN }]],
    ['no gate', [meta, {}]],
    ['no word of an answer at all', [meta]],
    ['a gate that is no id', [meta, { repliedTo: null }]],
  ])('takes no file for one of the reply with %s', (_name, given) => {
    expect(nativeReferences(...given)).toStrictEqual(told('answer', 'answer'));
  });

  it('never takes an attachment of the intent for a file of an answer', () => {
    // Not for a gate that names nothing either: an attachment has no gate.
    for (const repliedTo of [undefined, null, '', GATE_ONE]) {
      expect(nativeReferences({ attachments: [contract] }, { repliedTo })).toStrictEqual([
        {
          path: '.aidlc/references/a1-contract.md',
          filename: 'contract.md',
          mimeType: 'text/markdown',
          source: 'intent',
        },
      ]);
    }
  });

  it('gives two files of one name each a path of its own', () => {
    const again = committed('b9', 'schema.md', 'text/markdown', {
      humanTaskId: GATE_TWO,
      questionIndex: 0,
    });
    const both = nativeReferences({ answerAttachments: [schema, again] }, { repliedTo: GATE_TWO });
    expect(both).toStrictEqual([
      {
        path: '.aidlc/references/b1-schema.md',
        filename: 'schema.md',
        mimeType: 'text/markdown',
        source: 'answer',
      },
      {
        path: '.aidlc/references/b9-schema.md',
        filename: 'schema.md',
        mimeType: 'text/markdown',
        source: 'reply',
      },
    ]);
    expect(new Set(both.map((file) => file.path)).size).toBe(2);
  });

  it('names no file for a row that has none, and none that was uploaded and not sent', () => {
    expect(nativeReferences({})).toEqual([]);
    expect(nativeReferences(null)).toEqual([]);
    expect(
      nativeReferences(
        { pendingGateAttachments: [draft], pendingAttachmentUploads: [upload] },
        { repliedTo: GATE_OPEN },
      ),
    ).toEqual([]);
  });
});
