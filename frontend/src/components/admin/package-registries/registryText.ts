// Words for package registries, shared by the admin catalogue, the registry
// form, the selection of an environment and the read-only lines elsewhere.

import type {
  RegistryAuthKind,
  RegistryFamily,
  RegistryMode,
  RegistryVerificationStatus,
} from '@/services/packageRegistries';

export const REGISTRY_FAMILIES: RegistryFamily[] = ['npm', 'maven', 'python'];
export const REGISTRY_MODES: RegistryMode[] = ['replace', 'additional'];
export const REGISTRY_AUTH_KINDS: RegistryAuthKind[] = ['none', 'basic', 'token'];

export const FAMILY_LABELS: Record<RegistryFamily, string> = {
  npm: 'npm',
  maven: 'Maven',
  python: 'Python',
};

export const FAMILY_TOOLS: Record<RegistryFamily, string> = {
  npm: 'Serves npm, npx, pnpm, yarn and bun.',
  maven: 'Serves Maven and Gradle.',
  python: 'Serves pip and uv.',
};

export const MODE_LABELS: Record<RegistryMode, string> = {
  replace: 'Replace',
  additional: 'Additional',
};

export const MODE_SENTENCES: Record<RegistryMode, string> = {
  replace:
    'The default for every request that is not served by an additional registry or by a repository setting.',
  additional: 'Used beside the default.',
};

export const MODE_FAMILY_DETAILS: Record<RegistryMode, Record<RegistryFamily, string>> = {
  replace: {
    npm: 'For npm it becomes the default registry.',
    maven: 'For Maven it becomes the mirror of Maven Central.',
    python: 'For Python it becomes the index.',
  },
  additional: {
    npm: 'For npm it is used only for the listed scopes.',
    maven: 'For Maven it is an extra repository.',
    python: 'For Python it is an extra index.',
  },
};

export const AUTH_LABELS: Record<RegistryAuthKind, string> = {
  none: 'None',
  basic: 'User name and password',
  token: 'Token',
};

export const URL_EXAMPLES: Record<RegistryFamily, { nexus: string; artifactory: string }> = {
  npm: {
    nexus: 'https://nexus.example.com/repository/npm-group/',
    artifactory: 'https://example.jfrog.io/artifactory/api/npm/npm-virtual/',
  },
  maven: {
    nexus: 'https://nexus.example.com/repository/maven-public/',
    artifactory: 'https://example.jfrog.io/artifactory/maven-virtual/',
  },
  python: {
    nexus: 'https://nexus.example.com/repository/pypi-group/simple',
    artifactory: 'https://example.jfrog.io/artifactory/api/pypi/pypi-virtual/simple',
  },
};

export const VERIFICATION_LABELS: Record<RegistryVerificationStatus, string> = {
  verified: 'Verified',
  not_verified: 'Not verified',
  failed: 'Failed',
};

export const DEPENDENCY_CONFUSION_NOTE =
  'A package name that exists on both the public and the internal registry may be served by either. Choose Replace to avoid this.';

export const PYTHON_TOKEN_NOTE =
  'pip and uv can send only a user name and a password. The token is sent as the password of the user __token__.';

export const READ_ONLY_ACCOUNT_ADVICE =
  'Use an account that can only read packages. Agents never need to publish.';

export const REPLACE_IS_A_DEFAULT_NOTE =
  'Replace is a default, not a block: agents and repository settings can still name other registries. To enforce it, use a strict sandbox allowlist or an agent network without public egress.';

/** The statements every environment form shows about package registries. */
export const ENVIRONMENT_REGISTRY_STATEMENTS = [
  'Registries are used by agents during intents, not during the image build.',
  'A changed selection applies to intents started after the change.',
  'An edited registry definition applies from the next stage of running intents.',
  'Registries are not inherited from the base environment.',
];

export const STANDARD_ENVIRONMENT_STATEMENT =
  'The Standard environment cannot select package registries. Create a custom environment based on Standard to use one.';

export const PACKAGE_REGISTRIES_ADMIN_PATH = '/admin?tab=package-registries';

export const countOf = (count: number, singular: string, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;
