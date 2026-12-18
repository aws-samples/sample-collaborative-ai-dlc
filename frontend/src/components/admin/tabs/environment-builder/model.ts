import type {
  CatalogEnvironmentRecipe,
  ComputeCapability,
  ComputeSelection,
  EnvironmentRecipeInput,
  EnvironmentRevision,
  EnvironmentToolSnapshot,
  ManagedEnvironment,
  ManagedTool,
  ManagedToolVersion,
  ToolArchitecture,
} from '@/services/environments';

export const DEFAULT_COMPUTE: ComputeSelection = { type: 'microvms', architecture: 'arm64' };

// The effective compute of an environment record (absent field = default).
export const computeOf = (environment: Pick<ManagedEnvironment, 'compute'> | null | undefined) =>
  environment?.compute ?? DEFAULT_COMPUTE;

export const sameCompute = (a: ComputeSelection, b: ComputeSelection) =>
  a.type === b.type && a.architecture === b.architecture;

export const isDefaultCompute = (compute: ComputeSelection) =>
  sameCompute(compute, DEFAULT_COMPUTE);

// Stable string form for <Select> values and React keys.
export const computeKey = (compute: ComputeSelection) => `${compute.type}/${compute.architecture}`;
export const computeFromKey = (key: string): ComputeSelection => {
  const [type, architecture] = key.split('/');
  return { type, architecture } as ComputeSelection;
};

// Compute type and architecture are independent axes: the compute type says
// WHERE sessions run (serverless microVMs vs EC2 Instances in this account),
// the architecture says WHICH image is built (arm64 / x86_64). The UI keeps
// them as two separate controls; the capability matrix says which pairs this
// deployment supports.
export const COMPUTE_TYPE_OPTIONS: {
  value: ComputeSelection['type'];
  label: string;
  description: string;
}[] = [
  {
    value: 'microvms',
    label: 'microVMs',
    description: 'Serverless AgentCore microVMs. 1 GiB session storage, billed per session.',
  },
  {
    value: 'instances',
    label: 'Instances',
    description:
      'EC2 managed instances in this account. Persistent EBS workspace per session, sessions up to 14 days.',
  },
];

export const ARCHITECTURE_OPTIONS: { value: ComputeSelection['architecture']; label: string }[] = [
  { value: 'arm64', label: 'arm64' },
  { value: 'x86_64', label: 'x86_64' },
];

export const computeTypeLabel = (type: ComputeSelection['type']) =>
  COMPUTE_TYPE_OPTIONS.find((option) => option.value === type)?.label ?? type;

export const computeLabel = (compute: ComputeSelection) =>
  `${computeTypeLabel(compute.type)} · ${compute.architecture}`;

const REASON_TEXT: Record<string, string> = {
  MICROVMS_ARCHITECTURE_UNSUPPORTED: 'not offered on microVMs yet',
  INSTANCES_COMPUTE_NOT_CONFIGURED: 'Instances is not enabled on this deployment',
  AMD64_CORE_IMAGE_MISSING: 'no x86_64 core image published',
  NO_INSTANCE_TYPES: 'no instance types allowed for this architecture',
};

export const capabilityReason = (reason?: string) =>
  reason ? (REASON_TEXT[reason] ?? reason) : null;

export const cellFor = (
  cells: ComputeCapability[],
  type: ComputeSelection['type'],
  architecture: ComputeSelection['architecture'],
) => cells.find((cell) => cell.type === type && cell.architecture === architecture) ?? null;

// A compute type is selectable when at least one architecture is available
// for it. The reason shown for an unavailable type is its first cell's.
export const computeTypeAvailability = (
  cells: ComputeCapability[],
  type: ComputeSelection['type'],
) => {
  const own = cells.filter((cell) => cell.type === type);
  const available = own.some((cell) => cell.available);
  return { available, reason: available ? null : capabilityReason(own[0]?.reason) };
};

// Changing one axis keeps the other when that pair is available, and
// otherwise falls back to the first available architecture of the new type.
export const selectComputeType = (
  cells: ComputeCapability[],
  current: ComputeSelection,
  type: ComputeSelection['type'],
): ComputeSelection => {
  if (cellFor(cells, type, current.architecture)?.available) {
    return { type, architecture: current.architecture };
  }
  const fallback = cells.find((cell) => cell.type === type && cell.available);
  return { type, architecture: fallback?.architecture ?? current.architecture };
};

export const availableComputes = (capabilities: { combinations: ComputeCapability[] } | null) =>
  (capabilities?.combinations ?? []).filter((cell) => cell.available);

export const RUNTIME_IMAGE_LIMIT_BYTES = 2048 * 1024 * 1024;

export interface KeyValueEntry {
  name: string;
  value: string;
}

export interface EnvironmentForm {
  environmentId: string;
  name: string;
  description: string;
  baseEnvironmentId: string;
  compute: ComputeSelection;
  toolVersionIds: string[];
  aptPackages: KeyValueEntry[];
  environmentVariables: KeyValueEntry[];
  buildCommands: string[];
  osUpdates: boolean;
}

export const formArchitecture = (form: Pick<EnvironmentForm, 'compute'>): ToolArchitecture =>
  form.compute.architecture === 'x86_64' ? 'x86_64' : 'arm64';

export const toolVersionArchitecture = (version: ManagedToolVersion): ToolArchitecture =>
  version.definition.architecture === 'x86_64' ? 'x86_64' : 'arm64';

// Projects the catalog onto one architecture: each family keeps only the
// versions built for it, and recommendedVersionId points at that
// architecture's recommendation. Families with no build for the architecture
// are dropped. arm64 input is returned with the same shape as before, so the
// builder's composition logic stays architecture-agnostic.
export const toolsForArchitecture = (
  tools: ManagedTool[],
  architecture: ToolArchitecture,
): ManagedTool[] =>
  tools
    .map((tool) => ({
      ...tool,
      recommendedVersionId:
        architecture === 'x86_64'
          ? (tool.recommendedX86_64VersionId ?? null)
          : tool.recommendedVersionId,
      versions: tool.versions.filter(
        (version) => toolVersionArchitecture(version) === architecture,
      ),
    }))
    .filter((tool) => tool.versions.length > 0);

export const emptyEnvironmentForm = (): EnvironmentForm => ({
  environmentId: '',
  name: '',
  description: '',
  baseEnvironmentId: 'standard',
  compute: DEFAULT_COMPUTE,
  toolVersionIds: [],
  aptPackages: [],
  environmentVariables: [],
  buildCommands: [],
  // Off until an administrator turns it on; existing ones keep their recipe.
  osUpdates: false,
});

export const isCatalogRecipe = (
  recipe: EnvironmentRevision['recipe'] | undefined,
): recipe is CatalogEnvironmentRecipe => recipe?.schemaVersion === 2;

export const resolvedTools = (revision: EnvironmentRevision | null): EnvironmentToolSnapshot[] => {
  const recipe = revision?.flattenedRecipe;
  if (!isCatalogRecipe(recipe)) return [];
  return recipe.resolvedTools ?? recipe.tools;
};

export const directToolVersionIds = (revision: EnvironmentRevision | null) =>
  isCatalogRecipe(revision?.recipe) ? revision.recipe.toolVersionIds : [];

export const protectedRuntimeVersions = (revision: EnvironmentRevision | null) => {
  const recipe = revision?.flattenedRecipe;
  if (!recipe || recipe.schemaVersion !== 1) return { node: null, python: null };
  return {
    node: recipe.tools.node?.version ?? null,
    python: recipe.tools.python?.version ?? null,
  };
};

export const formFromRevision = (
  environment: ManagedEnvironment,
  revision: EnvironmentRevision | null,
): EnvironmentForm => {
  const recipe = revision?.recipe;
  return {
    environmentId: environment.environmentId,
    name: environment.name,
    description: environment.description ?? '',
    baseEnvironmentId:
      environment.environmentId === 'standard'
        ? ''
        : (recipe?.base?.environmentId ?? environment.baseEnvironmentId ?? 'standard'),
    compute: computeOf(environment),
    toolVersionIds: directToolVersionIds(revision),
    aptPackages: (recipe?.aptPackages ?? []).map((pkg) => ({
      name: pkg.name,
      value: pkg.version,
    })),
    environmentVariables: Object.entries(recipe?.environmentVariables ?? {}).map(
      ([name, value]) => ({ name, value }),
    ),
    buildCommands: [...(recipe?.buildCommands ?? [])],
    osUpdates: recipe?.osUpdates === true,
  };
};

export const recipeFromForm = (form: EnvironmentForm): EnvironmentRecipeInput => ({
  schemaVersion: 2,
  toolVersionIds: form.toolVersionIds,
  aptPackages: form.aptPackages
    .filter((entry) => entry.name.trim() || entry.value.trim())
    .map((entry) => ({ name: entry.name.trim(), version: entry.value.trim() })),
  environmentVariables: Object.fromEntries(
    form.environmentVariables
      .filter((entry) => entry.name.trim() || entry.value)
      .map((entry) => [entry.name.trim(), entry.value]),
  ),
  buildCommands: form.buildCommands.map((command) => command.trim()).filter(Boolean),
  ...(form.osUpdates ? { osUpdates: true } : {}),
});

const PACKAGE_PATTERN = /^[a-z0-9][a-z0-9+.-]*$/;
const VERSION_PATTERN = /^[0-9][0-9A-Za-z.+:~_-]*$/;
const VARIABLE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENVIRONMENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;

export const validateEnvironmentForm = (
  form: EnvironmentForm,
  projectedSize: number | null,
): string[] => {
  const issues: string[] = [];
  if (!form.name.trim()) issues.push('Give the environment a name.');
  const requestedId = form.environmentId.trim() || form.name.trim();
  const normalizedId = requestedId ? environmentIdPreview(requestedId) : '';
  if (form.environmentId.trim() && !/[a-z0-9]/i.test(form.environmentId)) {
    issues.push('The environment ID must contain at least one letter or digit.');
  } else if (requestedId && !ENVIRONMENT_ID_PATTERN.test(normalizedId)) {
    issues.push('The environment ID must start with a letter and contain 2–63 characters.');
  }
  if (normalizedId === 'rebuild') {
    issues.push('The environment ID "rebuild" is reserved by the platform.');
  }
  if (!form.baseEnvironmentId) issues.push('Choose a published base environment.');
  if (projectedSize !== null && projectedSize > RUNTIME_IMAGE_LIMIT_BYTES) {
    issues.push('The projected image is larger than the 2048 MiB runtime limit.');
  }

  for (const [index, entry] of form.aptPackages.entries()) {
    if (!entry.name.trim() && !entry.value.trim()) continue;
    if (!PACKAGE_PATTERN.test(entry.name.trim())) {
      issues.push(`Package ${index + 1} needs a valid Debian package name.`);
    }
    if (!VERSION_PATTERN.test(entry.value.trim())) {
      issues.push(`Package ${index + 1} needs an exact version.`);
    }
  }

  const variableNames = new Set<string>();
  for (const [index, entry] of form.environmentVariables.entries()) {
    if (!entry.name.trim() && !entry.value) continue;
    const name = entry.name.trim();
    if (!VARIABLE_PATTERN.test(name)) {
      issues.push(`Variable ${index + 1} needs an uppercase name such as JAVA_HOME.`);
    } else if (variableNames.has(name)) {
      issues.push(`Variable ${name} is listed more than once.`);
    }
    variableNames.add(name);
  }

  if (form.buildCommands.filter((command) => command.trim()).length > 20) {
    issues.push('At most 20 build commands are allowed.');
  }
  if (form.buildCommands.some((command) => /[\r\n]/.test(command))) {
    issues.push('Build commands must contain one command per row.');
  }

  return issues;
};

export const environmentIdPreview = (value: string) => {
  const collapsed = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  const withoutLeadingSeparator = collapsed.startsWith('-') ? collapsed.slice(1) : collapsed;
  const withoutBoundarySeparators = withoutLeadingSeparator.endsWith('-')
    ? withoutLeadingSeparator.slice(0, -1)
    : withoutLeadingSeparator;
  return withoutBoundarySeparators.slice(0, 63) || 'generated-after-you-enter-a-name';
};

export const formFingerprint = (form: EnvironmentForm) => JSON.stringify(form);

const GATED_SEVERITIES = new Set(['CRITICAL', 'HIGH']);

type ScannedRevision = Pick<EnvironmentRevision, 'scanFindings'>;

const completeFindings = (revision: ScannedRevision | null) => {
  const scan = revision?.scanFindings;
  return scan?.findings && !scan.findingsTruncated && !scan.incomplete ? scan.findings : null;
};

const findingKey = (finding: { id: string; packageName?: string | null }) =>
  `${finding.id}|${finding.packageName ?? ''}`;

// Critical and High findings the published revision has and a prepared
// revision does not, matched by finding and package: what publishing it would
// fix. Null when either scan is missing or partial, so a partial scan never
// reads as a fix.
export const findingsFixedSincePublished = (
  prepared: ScannedRevision,
  published: ScannedRevision | null,
): number | null => {
  const preparedFindings = completeFindings(prepared);
  const publishedFindings = completeFindings(published);
  if (!preparedFindings || !publishedFindings) return null;
  const remaining = new Set(preparedFindings.map(findingKey));
  return publishedFindings.filter(
    (finding) =>
      GATED_SEVERITIES.has(String(finding.severity).toUpperCase()) &&
      !remaining.has(findingKey(finding)),
  ).length;
};
