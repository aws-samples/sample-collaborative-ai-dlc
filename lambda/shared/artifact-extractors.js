import crypto from 'node:crypto';
import yaml from 'js-yaml';

const slugify = (value = '') =>
  String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';

const sha256 = (value = '') =>
  crypto
    .createHash('sha256')
    .update(String(value ?? ''))
    .digest('hex');

// A section slug is part of its graph vertex id (`section:<artifact>:<slug>`),
// so it must be unique within the artifact. It keeps the letters and digits of
// every script: methodology releases write headings in the conversation
// language, and an ASCII-only slug collapsed every non-Latin heading into one.
// Emoji go first, with the invisible variation selectors, joiners and keycap
// marks that would otherwise survive as combining marks (`⚠️ Risks` → `risks`).
const sectionSlug = (heading) =>
  String(heading)
    .normalize('NFKC')
    .replace(/(?:\p{Extended_Pictographic}|\u200d|\ufe0e|\ufe0f|\u20e3)+/gu, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

const splitSections = (content = '') => {
  const lines = String(content ?? '').split(/\r?\n/);
  const headings = [];
  lines.forEach((line, index) => {
    const m = /^(#{2,6})\s+(.+?)\s*$/.exec(line);
    if (m) headings.push({ level: m[1].length, heading: m[2].trim(), line: index });
  });
  if (!headings.length) return [];
  // A repeated heading (e.g. `### Acceptance Criteria` under every story) keeps
  // its plain slug the first time and is numbered after that, in document order.
  const used = new Set();
  return headings.map((h, i) => {
    const end = headings[i + 1]?.line ?? lines.length;
    const bodyLines = lines.slice(h.line + 1, end);
    const base = sectionSlug(h.heading) || `section-${i + 1}`;
    let slug = base;
    for (let n = 2; used.has(slug); n += 1) slug = `${base}-${n}`;
    used.add(slug);
    return {
      slug,
      heading: h.heading,
      level: h.level,
      order: i,
      startLine: h.line + 1,
      endLine: end,
      content: bodyLines.join('\n').trim(),
      contentHash: sha256(bodyLines.join('\n').trim()),
    };
  });
};

const extractCitations = (content = '') => {
  const found = new Set();
  const body = String(content ?? '');
  for (const m of body.matchAll(/\[\[([a-z0-9][a-z0-9-]*)\]\]/gi)) found.add(m[1].toLowerCase());
  return [...found].toSorted();
};

const fencedYaml = (content = '', key) => {
  const body = String(content ?? '');
  const values = [];
  let found = false;
  for (const m of body.matchAll(/```ya?ml\s*\n([\s\S]*?)\n```/gi)) {
    const parsed = yaml.load(m[1]);
    if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, key)) {
      found = true;
      values.push(...asList(parsed[key]));
    }
  }
  return found ? { [key]: values } : null;
};

const asList = (value) => (Array.isArray(value) ? value : []);
const text = (value, fallback = '') => (value == null ? fallback : String(value));

const normalizeItems = (artifactType, parsed, spec) => {
  const rows = asList(parsed?.[spec.key]);
  return rows.map((row, index) => {
    const rawId = row.id ?? row.slug ?? row.name ?? row.title ?? `${artifactType}-${index + 1}`;
    const slug = slugify(rawId);
    return {
      slug,
      label: spec.label,
      artifactType,
      order: index,
      title: text(row.title ?? row.name ?? rawId),
      props: spec.props(row),
    };
  });
};

// The extraction registry — THE single source of truth for typed artifact
// structure. Each entry owns:
//   key    — the top-level key of the fenced YAML block in the artifact body
//   label  — the derived graph vertex label items are mirrored as
//   props  — the prop mapper (extraction side)
//   doc    — authoring metadata (instruction side): description + field specs
//            with examples. The structure-contract renderer generates the
//            per-stage prompt instructions AND their examples from this, so
//            what agents are told to write and what the parser reads can
//            never drift (a round-trip test enforces it).
const INTENT_SPECS = {
  requirements: {
    key: 'requirements',
    label: 'Requirement',
    doc: {
      description: 'Each requirement the artifact defines, as one list entry.',
      fields: [
        {
          name: 'id',
          required: true,
          description: 'stable kebab-case id',
          example: 'req-user-login',
        },
        {
          name: 'title',
          required: true,
          description: 'one-line requirement name',
          example: 'User can log in',
        },
        {
          name: 'category',
          required: false,
          description: 'functional | non-functional | constraint',
          example: 'functional',
        },
        {
          name: 'priority',
          required: false,
          description: 'must-have | should-have | could-have',
          example: 'must-have',
        },
        {
          name: 'description',
          required: false,
          description: 'short statement of the requirement',
          example: 'Registered users authenticate with email and password.',
        },
        {
          name: 'acceptance_criteria',
          required: false,
          description: 'list of verifiable criteria',
          example: ['Valid credentials open a session', 'Five failures lock the account'],
        },
      ],
    },
    props: (r) => ({
      category: text(r.category),
      priority: text(r.priority),
      description: text(r.description ?? r.statement),
      acceptance_criteria: JSON.stringify(asList(r.acceptance_criteria)),
    }),
  },
  stories: {
    key: 'stories',
    label: 'Story',
    doc: {
      description: 'Each user story, one list entry per story.',
      fields: [
        {
          name: 'id',
          required: true,
          description: 'stable kebab-case id',
          example: 'story-user-login',
        },
        {
          name: 'title',
          required: true,
          description: 'one-line story name',
          example: 'User logs in with email',
        },
        {
          name: 'persona',
          required: false,
          description: 'persona id this story serves',
          example: 'registered-user',
        },
        {
          name: 'priority',
          required: false,
          description: 'must-have | should-have | could-have',
          example: 'must-have',
        },
        {
          name: 'covers',
          required: false,
          description: 'requirement ids this story covers',
          example: ['req-user-login'],
        },
        {
          name: 'depends_on',
          required: false,
          description: 'story ids this story depends on',
          example: [],
        },
        {
          name: 'acceptance_criteria',
          required: false,
          description: 'list of verifiable criteria',
          example: ['Login form accepts valid credentials'],
        },
      ],
    },
    props: (s) => ({
      persona: text(s.persona),
      priority: text(s.priority),
      acceptance_criteria: JSON.stringify(asList(s.acceptance_criteria)),
      depends_on: JSON.stringify(asList(s.depends_on)),
      covers: JSON.stringify(asList(s.covers)),
    }),
  },
  personas: {
    key: 'personas',
    label: 'Persona',
    doc: {
      description: 'Each persona, one list entry per persona.',
      fields: [
        {
          name: 'id',
          required: true,
          description: 'stable kebab-case id',
          example: 'registered-user',
        },
        { name: 'name', required: true, description: 'display name', example: 'Registered User' },
        {
          name: 'role',
          required: false,
          description: 'role or job the persona holds',
          example: 'Customer with an account',
        },
        {
          name: 'goals',
          required: false,
          description: 'list of goals',
          example: ['Access the account quickly'],
        },
        {
          name: 'pain_points',
          required: false,
          description: 'list of pain points',
          example: ['Forgotten passwords'],
        },
      ],
    },
    props: (p) => ({
      role: text(p.role),
      goals: JSON.stringify(asList(p.goals)),
      pain_points: JSON.stringify(asList(p.pain_points)),
    }),
  },
  components: {
    key: 'components',
    label: 'Component',
    doc: {
      description: 'Each architectural component, one list entry per component.',
      fields: [
        {
          name: 'id',
          required: true,
          description: 'stable kebab-case id',
          example: 'auth-service',
        },
        { name: 'name', required: true, description: 'component name', example: 'Auth Service' },
        {
          name: 'description',
          required: false,
          description: 'what the component does',
          example: 'Owns authentication and session issuance.',
        },
        {
          name: 'responsibilities',
          required: false,
          description: 'list of responsibilities',
          example: ['Verify credentials', 'Issue sessions'],
        },
        {
          name: 'depends_on',
          required: false,
          description: 'component ids this component depends on',
          example: ['user-store'],
        },
      ],
    },
    props: (c) => ({
      description: text(c.description),
      responsibilities: JSON.stringify(asList(c.responsibilities)),
      depends_on: JSON.stringify(asList(c.depends_on)),
    }),
  },
  decisions: {
    key: 'decisions',
    label: 'Decision',
    doc: {
      description: 'Each design/architecture decision, one list entry per decision.',
      fields: [
        {
          name: 'id',
          required: true,
          description: 'stable kebab-case id',
          example: 'dec-session-tokens',
        },
        {
          name: 'title',
          required: true,
          description: 'one-line decision name',
          example: 'Use short-lived session tokens',
        },
        {
          name: 'status',
          required: false,
          description: 'proposed | accepted | superseded',
          example: 'accepted',
        },
        {
          name: 'context',
          required: false,
          description: 'why the decision was needed',
          example: 'Sessions must survive container restarts.',
        },
        {
          name: 'decision',
          required: false,
          description: 'what was decided',
          example: 'Signed tokens with 15-minute expiry and refresh.',
        },
        {
          name: 'consequences',
          required: false,
          description: 'trade-offs accepted',
          example: 'Clients must handle refresh.',
        },
      ],
    },
    props: (d) => ({
      status: text(d.status),
      context: text(d.context),
      decision: text(d.decision),
      consequences: text(d.consequences),
    }),
  },
  'unit-of-work-story-map': {
    key: 'mappings',
    label: 'StoryMapEntry',
    doc: {
      description: 'One entry per unit of work, mapping the stories it delivers.',
      fields: [
        {
          name: 'id',
          required: true,
          description: 'stable kebab-case id (map-<unit>)',
          example: 'map-auth',
        },
        { name: 'unit', required: true, description: 'unit-of-work slug', example: 'auth' },
        {
          name: 'stories',
          required: true,
          description: 'story ids delivered by this unit',
          example: ['story-user-login'],
        },
      ],
    },
    props: (m) => ({
      unit: text(m.unit),
      stories: JSON.stringify(asList(m.stories)),
    }),
  },
  'unit-of-work-dependency': {
    key: 'contracts',
    label: 'Contract',
    doc: {
      description:
        'Each interface contract between units (provider exposes, consumers consume), one list entry per contract.',
      fields: [
        {
          name: 'id',
          required: true,
          description: 'stable kebab-case id',
          example: 'contract-auth-api',
        },
        {
          name: 'title',
          required: true,
          description: 'one-line contract name',
          example: 'Auth session API',
        },
        {
          name: 'provider',
          required: true,
          description: 'unit slug that provides the interface',
          example: 'auth',
        },
        {
          name: 'consumers',
          required: true,
          description: 'unit slugs that consume it',
          example: ['billing'],
        },
        { name: 'kind', required: false, description: 'api | event | schema', example: 'api' },
        {
          name: 'description',
          required: false,
          description: 'what the contract covers',
          example: 'Session validation endpoint for downstream units.',
        },
      ],
    },
    props: (c) => ({
      provider: text(c.provider),
      consumers: JSON.stringify(asList(c.consumers)),
      kind: text(c.kind),
      description: text(c.description),
    }),
  },
};

// The same item shape for a construction NFR output. Those are written once per
// unit of work, so their items belong to the document that defines them
// (`documentScoped`): an id repeated by another unit or document is another item.
const perUnitSpec = (base, { description, fields, props = base.props }) => ({
  ...base,
  documentScoped: true,
  doc: {
    description,
    fields: base.doc.fields.map((field) => ({ ...field, ...fields[field.name] })),
  },
  props,
});

const nfrRequirementsSpec = (artifactType, { id, title, description, criterion }) =>
  perUnitSpec(INTENT_SPECS.requirements, {
    description: `Each requirement \`${artifactType}\` defines, as one list entry.`,
    fields: {
      id: { example: id },
      title: { example: title },
      category: { description: 'always non-functional', example: 'non-functional' },
      description: { example: description },
      acceptance_criteria: { example: [criterion] },
    },
    // The artifact type decides the category, as it decides the label.
    props: (r) => ({ ...INTENT_SPECS.requirements.props(r), category: 'non-functional' }),
  });

const REGISTRY = Object.freeze({
  ...INTENT_SPECS,
  'performance-requirements': nfrRequirementsSpec('performance-requirements', {
    id: 'nfr-perf-response-time',
    title: 'API response time',
    description: 'Reads answer within the latency budget.',
    criterion: 'p95 response time is below 200 ms',
  }),
  'security-requirements': nfrRequirementsSpec('security-requirements', {
    id: 'nfr-sec-encryption-at-rest',
    title: 'Data is encrypted at rest',
    description: 'Stored customer data is unreadable without the key.',
    criterion: 'Every data store has encryption enabled',
  }),
  'scalability-requirements': nfrRequirementsSpec('scalability-requirements', {
    id: 'nfr-scale-peak-load',
    title: 'Peak load is absorbed',
    description: 'Capacity follows demand without manual action.',
    criterion: '500 requests per second are served without errors',
  }),
  'reliability-requirements': nfrRequirementsSpec('reliability-requirements', {
    id: 'nfr-rel-availability',
    title: 'Monthly availability',
    description: 'The service stays reachable through single-zone failures.',
    criterion: 'Monthly availability is at least 99.9%',
  }),
  'tech-stack-decisions': perUnitSpec(INTENT_SPECS.decisions, {
    description: 'Each technology selection `tech-stack-decisions` records, as one list entry.',
    fields: {
      id: { example: 'dec-stack-session-store' },
      title: { example: 'Use DynamoDB for session state' },
      context: { example: 'Session reads need single-digit millisecond latency.' },
      decision: { example: 'DynamoDB on-demand table keyed by session id.' },
      consequences: { example: 'Query patterns are fixed by the key design.' },
    },
  }),
  'logical-components': perUnitSpec(INTENT_SPECS.components, {
    description: 'Each logical component `logical-components` defines, as one list entry.',
    fields: {
      id: { example: 'session-cache' },
      name: { example: 'Session Cache' },
      description: { example: 'Holds active sessions close to the API.' },
      responsibilities: { example: ['Serve session lookups', 'Expire idle sessions'] },
      depends_on: { example: ['session-store'] },
    },
  }),
});

// Check the fenced YAML block parses. Used by extractArtifactStructure and the
// create_artifact write guard. Unregistered types have no block → valid.
const validateStructuredBlock = ({ artifactType, content = '' } = {}) => {
  const spec = REGISTRY[text(artifactType)];
  if (!spec) return { ok: true, error: null };
  try {
    fencedYaml(content, spec.key);
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
};

const extractArtifactStructure = ({ artifactType, artifactId, content = '' } = {}) => {
  const type = text(artifactType);
  const sections = splitSections(content);
  const citations = extractCitations(content);
  const spec = REGISTRY[type];
  let items = [];
  let structured = null;
  let error = null;
  if (spec) {
    const validation = validateStructuredBlock({ artifactType: type, content });
    error = validation.error;
    if (validation.ok) {
      structured = fencedYaml(content, spec.key);
      if (structured) items = normalizeItems(type, structured, spec);
    }
  }
  return {
    artifactId: text(artifactId),
    artifactType: type,
    contentHash: sha256(content),
    sections,
    citations,
    items,
    structuredKey: spec?.key ?? null,
    structuredPresent: Boolean(structured),
    error,
  };
};

export {
  REGISTRY,
  extractArtifactStructure,
  validateStructuredBlock,
  extractCitations,
  splitSections,
  slugify,
  sha256,
};
export default {
  REGISTRY,
  extractArtifactStructure,
  validateStructuredBlock,
  extractCitations,
  splitSections,
  slugify,
  sha256,
};
