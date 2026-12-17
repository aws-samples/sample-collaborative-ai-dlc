import { DERIVED_ITEM_LABELS, jsonListProp as jsonList } from './graph-rows.js';

const briefItem = (item) => ({ slug: item.slug, title: item.title ?? '' });

export function buildItemCoverage(items, { unitSlug = null } = {}) {
  const byLabel = (label) => items.filter((item) => item.label === label);
  const requirements = byLabel('Requirement');
  const stories = byLabel('Story');
  const mappings = byLabel('StoryMapEntry');
  const contracts = byLabel('Contract');
  const components = byLabel('Component');
  const storySlugs = new Set(stories.map((item) => item.slug));
  const requirementSlugs = new Set(requirements.map((item) => item.slug));
  const coveredRequirements = new Set(stories.flatMap((item) => jsonList(item.covers)));
  const uncovered = requirements.filter((item) => !coveredRequirements.has(item.slug));
  const mappedStories = new Set(mappings.flatMap((item) => jsonList(item.stories)));
  const unknownReferences = [];
  for (const story of stories) {
    for (const ref of jsonList(story.covers)) {
      if (!requirementSlugs.has(ref))
        unknownReferences.push({
          kind: 'story-covers-unknown-requirement',
          from: story.slug,
          ref,
        });
    }
  }
  for (const mapping of mappings) {
    for (const ref of jsonList(mapping.stories)) {
      if (!storySlugs.has(ref))
        unknownReferences.push({
          kind: 'mapping-references-unknown-story',
          from: mapping.slug,
          ref,
        });
    }
  }
  const componentSlugs = new Set(components.map((item) => item.slug));
  for (const component of components) {
    for (const ref of jsonList(component.depends_on)) {
      if (!componentSlugs.has(ref))
        unknownReferences.push({
          kind: 'component-depends-unknown-component',
          from: component.slug,
          ref,
        });
    }
  }
  const dependencies = new Map(
    components.map((item) => [
      item.slug,
      jsonList(item.depends_on).filter((dependency) => componentSlugs.has(dependency)),
    ]),
  );
  const remaining = new Set(dependencies.keys());
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const slug of remaining) {
      if (dependencies.get(slug).every((dependency) => !remaining.has(dependency))) {
        remaining.delete(slug);
        progressed = true;
      }
    }
  }
  const result = {
    counts: {
      requirements: requirements.length,
      stories: stories.length,
      mappings: mappings.length,
      contracts: contracts.length,
      components: components.length,
    },
    uncoveredRequirements: uncovered.map(briefItem),
    uncoveredMustHave: uncovered
      .filter((item) =>
        String(item.priority ?? '')
          .toLowerCase()
          .startsWith('must'),
      )
      .map(briefItem),
    unmappedStories: stories.filter((item) => !mappedStories.has(item.slug)).map(briefItem),
    unknownReferences,
    componentCycles: [...remaining].toSorted(),
  };
  if (unitSlug) {
    const storyIds = new Set(
      mappings.filter((item) => item.unit === unitSlug).flatMap((item) => jsonList(item.stories)),
    );
    result.unit = {
      slug: unitSlug,
      stories: stories.filter((item) => storyIds.has(item.slug)).map(briefItem),
      storyIds: [...storyIds].toSorted(),
      contracts: contracts
        .filter((item) => item.provider === unitSlug || jsonList(item.consumers).includes(unitSlug))
        .map((item) => ({
          slug: item.slug,
          title: item.title ?? '',
          role: item.provider === unitSlug ? 'provides' : 'consumes',
          provider: item.provider ?? '',
          consumers: jsonList(item.consumers),
        })),
    };
  }
  return result;
}

// Sources with no links must remain in the plan: a storage-backed sweep still
// needs to retire their previous managed edges after an authored ref is removed.
export function planItemEdges(items, units = [], maxEdges = Infinity) {
  const bySlug = new Map(DERIVED_ITEM_LABELS.map((label) => [label, new Map()]));
  bySlug.set('UnitOfWork', new Map(units.map((unit) => [unit.slug, unit.id])));
  for (const item of items) bySlug.get(item.label)?.set(item.slug, item.id);
  const target = (label, slug) => bySlug.get(label)?.get(String(slug)) ?? null;
  const managed = {
    Story: ['COVERS', 'FOR_PERSONA', 'DEPENDS_ON'],
    Component: ['DEPENDS_ON'],
    StoryMapEntry: ['IMPLEMENTS'],
    UnitOfWork: ['EXPOSES', 'CONSUMES_CONTRACT'],
  };
  const references = {
    Story: (item) => [
      ['COVERS', 'Requirement', jsonList(item.covers)],
      ['FOR_PERSONA', 'Persona', item.persona ? [item.persona] : []],
      ['DEPENDS_ON', 'Story', jsonList(item.depends_on)],
    ],
    Component: (item) => [['DEPENDS_ON', 'Component', jsonList(item.depends_on)]],
    StoryMapEntry: (item) => [
      ['IMPLEMENTS', 'Story', jsonList(item.stories)],
      ['IMPLEMENTS', 'UnitOfWork', item.unit ? [item.unit] : []],
    ],
  };
  let count = 0;
  const source = (row) => {
    const seen = new Set();
    const plan = {
      label: row.label,
      id: row.id,
      managed: managed[row.label],
      links: [],
    };
    const add = (edge, toLabel, toId) => {
      const key = JSON.stringify([edge, toId]);
      if (!toId || toId === row.id || seen.has(key)) return;
      if (count === maxEdges)
        throw Object.assign(new Error('Derived item relationships exceed the requested bound'), {
          code: 'DERIVATION_EDGE_LIMIT',
          statusCode: 413,
        });
      seen.add(key);
      count += 1;
      plan.links.push({ edge, toLabel, toId });
    };
    return { plan, add };
  };
  const plans = [];
  for (const item of items) {
    if (!Object.hasOwn(references, item.label)) continue;
    const current = source(item);
    for (const [edge, toLabel, slugs] of references[item.label](item))
      for (const slug of slugs) current.add(edge, toLabel, target(toLabel, slug));
    plans.push(current.plan);
  }
  const unitSources = units.map((unit) => source({ ...unit, label: 'UnitOfWork' }));
  const byUnitId = new Map(unitSources.map((unit) => [unit.plan.id, unit]));
  for (const contract of items.filter((item) => item.label === 'Contract')) {
    const link = (slug, edge) => {
      byUnitId.get(target('UnitOfWork', slug))?.add(edge, 'Contract', contract.id);
    };
    if (contract.provider) link(contract.provider, 'EXPOSES');
    for (const consumer of jsonList(contract.consumers)) link(consumer, 'CONSUMES_CONTRACT');
  }
  return [...plans, ...unitSources.map((unit) => unit.plan)];
}
