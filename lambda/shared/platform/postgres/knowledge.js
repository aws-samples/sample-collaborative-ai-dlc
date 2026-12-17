import { createHash } from 'node:crypto';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { transaction } from './database.js';
import { createPostgresArtifactRepository } from './artifacts.js';
import { createPostgresProjectKnowledge } from './project-knowledge.js';
import { createPostgresCodeFiles } from './code-files.js';
import { createPostgresInfluences } from './influence.js';
import { requireSpaceAccess } from './access.js';
import { newProjectRecord, projectInput, repositoryChange } from '../project-input.js';
import { PlatformError, requireIdentifier, conditionalFailure } from '../contracts.js';

const digest = (content) => createHash('sha256').update(content).digest('hex');
const scoped = ({ projectId, intentId }) => [
  requireIdentifier(projectId, 'projectId'),
  requireIdentifier(intentId, 'intentId'),
];
const item = (result) => result.rows[0]?.data ?? null;

export function createPostgresKnowledgeRepository(
  pool,
  { clock = () => new Date().toISOString(), ids, binding, library, roles } = {},
) {
  return Object.freeze({
    async createProject({ projectId, name, description = '', settings = {} }) {
      const data = newProjectRecord({ projectId, name, description, settings }, clock());
      try {
        await pool.query('INSERT INTO knowledge_projects(project_id,data) VALUES($1,$2)', [
          projectId,
          data,
        ]);
      } catch (error) {
        if (error.code === '23505') throw conditionalFailure('Space already exists');
        throw error;
      }
      return data;
    },
    async getProject(projectId) {
      return item(
        await pool.query('SELECT data FROM knowledge_projects WHERE project_id=$1', [
          requireIdentifier(projectId, 'projectId'),
        ]),
      );
    },
    async updateProject({ projectId, userId, patch }) {
      return transaction(pool, async (db) => {
        await db.query('SELECT space_id FROM membership_scopes WHERE space_id=$1 FOR UPDATE', [
          requireIdentifier(projectId, 'projectId'),
        ]);
        await requireSpaceAccess(db, projectId, userId, 'manage');
        const row = (
          await db.query('SELECT data FROM knowledge_projects WHERE project_id=$1 FOR UPDATE', [
            projectId,
          ])
        ).rows[0];
        if (!row) throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
        const now = clock();
        const data = {
          ...row.data,
          ...projectInput(patch, { now, current: row.data }),
          updatedAt: now,
        };
        await db.query('UPDATE knowledge_projects SET data=$2 WHERE project_id=$1', [
          projectId,
          data,
        ]);
        if (data.discoverable === false)
          await db.query('DELETE FROM space_access_requests WHERE space_id=$1', [projectId]);
        return data;
      });
    },
    async changeRepository({ projectId, userId, action, repository, url }) {
      return transaction(pool, async (db) => {
        await requireSpaceAccess(db, projectId, userId, 'manage');
        const current = item(
          await db.query('SELECT data FROM knowledge_projects WHERE project_id=$1 FOR UPDATE', [
            projectId,
          ]),
        );
        if (!current) throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
        const now = clock();
        const changed = repositoryChange(current, { action, repository, url }, now);
        await db.query('UPDATE knowledge_projects SET data=$2 WHERE project_id=$1', [
          projectId,
          { ...current, ...changed, updatedAt: now },
        ]);
        return action === 'add'
          ? changed.repos.find((repo) => repo.url === repository.url)
          : { removed: url };
      });
    },
    async ensureIntent({ projectId, intentId, title = '', revision = 0 }) {
      if (!Number.isSafeInteger(revision) || revision < 0)
        throw new PlatformError(
          'INVALID_REVISION',
          'Intent projection revision must be non-negative',
        );
      const data = {
        id: intentId,
        projectId,
        title,
        projectionRevision: revision,
        createdAt: clock(),
      };
      await pool.query(
        `INSERT INTO knowledge_intents(project_id,intent_id,data) VALUES($1,$2,$3)
         ON CONFLICT(intent_id) DO UPDATE SET data=knowledge_intents.data ||
           jsonb_build_object('title',EXCLUDED.data->'title','projectionRevision',EXCLUDED.data->'projectionRevision')
         WHERE knowledge_intents.project_id=EXCLUDED.project_id
           AND COALESCE((knowledge_intents.data->>'projectionRevision')::integer,-1)<
             (EXCLUDED.data->>'projectionRevision')::integer`,
        [...scoped({ projectId, intentId }), data],
      );
      const current = item(
        await pool.query(
          'SELECT data FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2',
          [projectId, intentId],
        ),
      );
      if (!current) throw conditionalFailure('The intent identity belongs to another space');
      return current;
    },
    async getIntent(scope) {
      return item(
        await pool.query(
          'SELECT data FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2',
          scoped(scope),
        ),
      );
    },
    ...createPostgresArtifactRepository(pool, { clock, ids, binding, library, roles }),
    ...createPostgresProjectKnowledge(pool, { clock, binding }),
    ...createPostgresCodeFiles(pool, { clock, ids, binding }),
    ...createPostgresInfluences(pool, { clock, binding }),
  });
}

export const createPostgresCatalogRepository = (pool) => ({
  async putVersion({ tenantId, blockId, version, content }) {
    for (const [name, id] of Object.entries({ tenantId, blockId, version }))
      requireIdentifier(id, name);
    const canonical = canonicalJson(content);
    const hash = digest(canonical);
    const result = await pool.query(
      `INSERT INTO catalog_versions(tenant_id,block_id,version,digest,data) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(tenant_id,block_id,version) DO UPDATE SET digest=catalog_versions.digest
       WHERE catalog_versions.digest=EXCLUDED.digest RETURNING data`,
      [tenantId, blockId, version, hash, content],
    );
    if (!result.rowCount) throw conditionalFailure('Published catalog versions are immutable');
    return result.rows[0].data;
  },
  async getVersion({ tenantId, blockId, version }) {
    return item(
      await pool.query(
        'SELECT data FROM catalog_versions WHERE tenant_id=$1 AND block_id=$2 AND version=$3',
        [tenantId, blockId, version],
      ),
    );
  },
});
