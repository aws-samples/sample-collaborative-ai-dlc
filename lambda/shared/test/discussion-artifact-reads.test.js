import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { fetchArtifactHistory } from '../artifact-history.js';
import { legacyVersionId } from '../artifact-versioning.js';
import {
  listDiscussionArtifacts,
  pinDiscussionArtifact,
  readDiscussionArtifact,
} from '../discussion-artifacts.js';
import { createEngineGraphOps } from '../engine-graph-ops.js';

const __ = gremlin.process.statics;
const intentId = 'discussion-artifact-reads';
const unrelatedBody = 'UNRELATED_ARTIFACT_BODY';
const unrequestedVersionBody = 'UNREQUESTED_VERSION_BODY';
let connection;
let g;
let head;
let legacy;
let reads;

const add = async (label, props) => {
  let query = g.addV(label);
  for (const [key, value] of Object.entries(props)) query = query.property(key, value);
  return (await query.id().next()).value;
};
const link = (from, label, to) => g.V(from).addE(label).to(__.V(to)).next();

beforeAll(async () => {
  connection = new gremlin.driver.DriverRemoteConnection(
    `ws://${process.env.NEPTUNE_ENDPOINT}:${process.env.GREMLIN_PORT}/gremlin`,
  );
  g = gremlin.process.AnonymousTraversalSource.traversal()
    .withRemote(connection)
    .withStrategies(
      new PartitionStrategy({
        partitionKey: '_partition',
        writePartition: intentId,
        readPartitions: [intentId],
      }),
    );
  const submit = connection.submit.bind(connection);
  vi.spyOn(connection, 'submit').mockImplementation(async (...args) => {
    const result = await submit(...args);
    reads.push(inspect(result, { depth: null, maxStringLength: null }));
    return result;
  });
});

afterAll(async () => {
  await connection?.close();
});

beforeEach(async () => {
  reads = [];
  await g.V().drop().next();
  const intent = await add('Intent', { id: intentId });
  const identity = {
    intent_id: intentId,
    artifact_type: 'requirements',
    created_by_stage_instance_id: 'si-req',
  };
  head = await add('Artifact', {
    ...identity,
    id: 'requirements',
    title: 'Requirements',
    content: '# Current',
    updated_at: '2026-12-01',
    generation: 2,
    artifact_aliases: JSON.stringify(['old-requirements']),
  });
  legacy = {
    ...identity,
    id: 'old-requirements',
    title: 'Old requirements',
    content: '# Legacy',
    updated_at: '2026-11-01',
    generation: 1,
    superseded_at: '2026-12-01',
  };
  const legacyVertex = await add('Artifact', legacy);
  const unrelated = await add('Artifact', {
    ...identity,
    id: 'design',
    artifact_type: 'design',
    content: unrelatedBody,
  });
  for (const vertex of [head, legacyVertex, unrelated]) await link(intent, 'CONTAINS', vertex);
  for (const [id, content] of [
    ['requirements:v1', '# Archived'],
    ['requirements:v0', unrequestedVersionBody],
  ]) {
    const version = await add('ArtifactVersion', {
      id,
      content,
      artifact_id: 'requirements',
      intent_id: intentId,
      generation: 1,
    });
    await link(head, 'HAS_VERSION', version);
  }
  reads = [];
});

describe('discussion artifact reads against Gremlin', () => {
  it('loads only the requested native version and its current head', async () => {
    expect(
      await readDiscussionArtifact(g, intentId, {
        artifactId: 'requirements',
        versionId: 'requirements:v1',
      }),
    ).toMatchObject({ available: true, content: '# Archived', hasNewerVersion: true });
    const returnedData = reads.join('\n');
    expect(returnedData).toContain('# Archived');
    expect(returnedData).not.toContain(unrelatedBody);
    expect(returnedData).not.toContain(unrequestedVersionBody);
    expect(returnedData).not.toContain('# Legacy');
  });

  it('keeps legacy ids and aliases readable without loading unrelated artifacts', async () => {
    expect(
      await readDiscussionArtifact(g, intentId, {
        artifactId: 'old-requirements',
        versionId: legacyVersionId(legacy),
      }),
    ).toMatchObject({ available: true, content: '# Legacy', hasNewerVersion: true });
    expect(reads.join('\n')).not.toContain(unrelatedBody);
    expect(reads.join('\n')).not.toContain(unrequestedVersionBody);
  });

  it('lists native and legacy versions with their original content metadata', async () => {
    const versions = await listDiscussionArtifacts(g, intentId, 'requirements');
    expect(versions.map((version) => version.versionId)).toEqual(
      expect.arrayContaining([
        'current',
        'requirements:v1',
        'requirements:v0',
        legacyVersionId(legacy),
      ]),
    );
    expect(versions.find((version) => version.versionId === 'current').size).toBe(
      '# Current'.length,
    );
    expect(reads.join('\n')).not.toContain(unrelatedBody);
    const history = await fetchArtifactHistory(g, intentId, 'old-requirements');
    expect(history.head.content).toBe('# Current');
  });

  it('pins only the requested current artifact and detects later changes to its checkpoint', async () => {
    const pinned = await pinDiscussionArtifact(g, intentId, {
      artifactId: 'requirements',
      versionId: 'current',
    });
    expect(reads.join('\n')).not.toContain(unrelatedBody);
    expect(pinned).not.toHaveProperty('content');
    expect(await readDiscussionArtifact(g, intentId, pinned)).toMatchObject({
      available: true,
      content: '# Current',
      hasNewerVersion: false,
    });
    await g.V(head).property(gremlin.process.cardinality.single, 'content', '# Edited').next();
    expect(await readDiscussionArtifact(g, intentId, pinned)).toMatchObject({
      available: true,
      content: '# Current',
      hasNewerVersion: true,
    });
    await g.V(head).property('superseded_at', '2026-12-02').next();
    expect(await readDiscussionArtifact(g, intentId, pinned)).toMatchObject({
      available: true,
      content: '# Current',
      hasNewerVersion: false,
      sourceAvailable: false,
    });
  });

  it('does not substitute the current head for a missing or foreign version', async () => {
    const foreignIntent = await add('Intent', { id: 'foreign' });
    const foreignVersion = await add('ArtifactVersion', {
      id: 'foreign-version',
      artifact_id: 'requirements',
      intent_id: 'foreign',
      content: '# Foreign',
    });
    await link(foreignIntent, 'HAS_CHECKPOINT_VERSION', foreignVersion);
    for (const versionId of ['missing', 'foreign-version']) {
      expect(
        await readDiscussionArtifact(g, intentId, { artifactId: 'requirements', versionId }),
      ).toEqual({ available: false, hasNewerVersion: false });
    }
  });

  it('prioritizes selected and recent attachments and excludes old or redacted references', async () => {
    const discussionId = 'discussion';
    const intent = (await g.V().has('Intent', 'id', intentId).id().next()).value;
    const discussion = await add('Discussion', {
      id: discussionId,
      intent_id: intentId,
      entity_type: 'artifact',
      entity_id: 'requirements',
    });
    await link(intent, 'HAS_DISCUSSION', discussion);
    const reference = (artifactId, versionId = 'missing') => ({
      kind: 'artifact',
      artifactId,
      versionId,
    });
    for (let index = 0; index < 45; index++) {
      const attachments =
        index === 0
          ? [reference('too-old')]
          : index === 1
            ? [reference('requirements', 'requirements:v1')]
            : index === 44
              ? Array.from({ length: 22 }, (_, id) => reference(`recent-${id}`))
              : [];
      const message = await add('DiscussionMessage', {
        id: `message-${index}`,
        discussion_id: discussionId,
        intent_id: intentId,
        created_at: String(index).padStart(3, '0'),
        content: `Message ${index}`,
        attachments: JSON.stringify(attachments),
      });
      await link(discussion, 'HAS_MESSAGE', message);
    }
    const redacted = await add('DiscussionMessage', {
      id: 'redacted',
      discussion_id: discussionId,
      intent_id: intentId,
      created_at: '045',
      redacted: true,
      content: '[redacted]',
      attachments: JSON.stringify([reference('redacted-artifact')]),
    });
    const pending = await add('DiscussionMessage', {
      id: 'pending',
      discussion_id: discussionId,
      intent_id: intentId,
      created_at: '046',
    });
    await link(discussion, 'HAS_MESSAGE', redacted);
    await link(discussion, 'HAS_MESSAGE', pending);
    reads = [];
    const context = await createEngineGraphOps({ g, scope: { intentId } }).readDiscussionContext({
      discussionId,
      messageId: 'pending',
      selectedMessageIds: ['message-1'],
    });
    expect(context.sharedArtifacts).toHaveLength(20);
    expect(context.sharedArtifacts[0]).toMatchObject({
      artifactId: 'requirements',
      content: '# Archived',
    });
    const artifactIds = context.sharedArtifacts.map((artifact) => artifact.artifactId);
    expect(artifactIds).not.toContain('too-old');
    expect(artifactIds).not.toContain('redacted-artifact');
    expect(context.anchor.content).toBe('# Current');
    expect(reads.join('\n')).not.toContain(unrelatedBody);
  });
});
