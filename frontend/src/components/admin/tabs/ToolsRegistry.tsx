import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toolsQuery } from '@/lib/settingsQueries';
import { queryClient, type FetchMode } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleCheck,
  Copy,
  ExternalLink,
  Hammer,
  Info,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  ShieldQuestion,
  Star,
  Trash2,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { RelativeTime } from '@/components/ui/relative-time';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { SettingsCard } from '@/components/settings/SettingsCard';
import {
  environmentsService,
  toolsService,
  type ManagedTool,
  type ManagedToolVersion,
  type ToolArchitecture,
  type ToolExecutable,
  type ToolVerification,
  type ToolVersionDefinition,
} from '@/services/environments';
import { rustInstallerScript } from './tool-presets';
import { ApiError } from '@/services/api';
import { TONE_CLASSES, getStatus, type ToolStatusKey } from '@/lib/statusModel';
import { StatusPill } from '@/components/ui/status-pill';
import { cn } from '@/lib/utils';
import {
  Disclosure,
  FindingsPreview,
  LIST_CONTROLS_MIN_ITEMS,
  ProcessOverview,
  severityClass,
  severityLabel,
  sortedFindings,
} from './environment-builder/ui';
import { ecrImageConsoleUrl, httpsHref, scanFindingsNote } from '@/lib/ecrConsole';
import { toolVersionArchitecture } from './environment-builder/model';

// Each architecture keeps its own recommended version per tool family.
const recommendedIdFor = (tool: ManagedTool | null | undefined, architecture: ToolArchitecture) =>
  (architecture === 'x86_64' ? tool?.recommendedX86_64VersionId : tool?.recommendedVersionId) ??
  null;
const isRecommended = (tool: ManagedTool, version: ManagedToolVersion) =>
  version.versionId === recommendedIdFor(tool, toolVersionArchitecture(version));
const ARCHITECTURE_LABELS: Record<ToolArchitecture, string> = {
  arm64: 'Linux ARM64',
  x86_64: 'Linux x86_64',
};

const ACTIVE_STATUSES = new Set(['QUEUED', 'BUILDING', 'SCANNING']);
type ToolFilter = 'all' | 'attention' | 'progress' | 'published';
const PRESETS = ['generic', 'java', 'go', 'rust', 'maven', 'gradle', 'dotnet'] as const;
type VerificationPreset = (typeof PRESETS)[number];
const PRESET_LABELS: Record<VerificationPreset, string> = {
  generic: 'Other CLI',
  java: 'Java JDK',
  go: 'Go SDK',
  rust: 'Rust toolchain',
  maven: 'Apache Maven',
  gradle: 'Gradle',
  dotnet: '.NET SDK',
};

interface PresetExample {
  version: string;
  distribution: string;
  publisher: string;
  alternative?: string;
  downloadUrl: Record<ToolArchitecture, string>;
}

const PRESET_EXAMPLES: Record<VerificationPreset, PresetExample> = {
  generic: {
    version: '1.0.0',
    distribution: 'Tool name',
    publisher: 'Publisher',
    downloadUrl: {
      arm64: 'https://publisher.example/tool-1.0.0-linux-arm64.tar.gz',
      x86_64: 'https://publisher.example/tool-1.0.0-linux-x64.tar.gz',
    },
  },
  java: {
    version: '21.0.8.9.1',
    distribution: 'Amazon Corretto',
    publisher: 'Amazon Web Services',
    alternative: 'Amazon Corretto',
    downloadUrl: {
      arm64:
        'https://corretto.aws/downloads/resources/21.0.8.9.1/amazon-corretto-21.0.8.9.1-linux-aarch64.tar.gz',
      x86_64:
        'https://corretto.aws/downloads/resources/21.0.8.9.1/amazon-corretto-21.0.8.9.1-linux-x64.tar.gz',
    },
  },
  go: {
    version: '1.25.0',
    distribution: 'Go',
    publisher: 'The Go project',
    downloadUrl: {
      arm64: 'https://go.dev/dl/go1.25.0.linux-arm64.tar.gz',
      x86_64: 'https://go.dev/dl/go1.25.0.linux-amd64.tar.gz',
    },
  },
  rust: {
    version: '1.89.0',
    distribution: 'Rust',
    publisher: 'The Rust Project',
    downloadUrl: {
      arm64: 'https://static.rust-lang.org/dist/rust-1.89.0-aarch64-unknown-linux-gnu.tar.gz',
      x86_64: 'https://static.rust-lang.org/dist/rust-1.89.0-x86_64-unknown-linux-gnu.tar.gz',
    },
  },
  maven: {
    version: '3.9.11',
    distribution: 'Apache Maven',
    publisher: 'The Apache Software Foundation',
    downloadUrl: {
      arm64:
        'https://dlcdn.apache.org/maven/maven-3/3.9.11/binaries/apache-maven-3.9.11-bin.tar.gz',
      x86_64:
        'https://dlcdn.apache.org/maven/maven-3/3.9.11/binaries/apache-maven-3.9.11-bin.tar.gz',
    },
  },
  gradle: {
    version: '9.0.0',
    distribution: 'Gradle',
    publisher: 'Gradle Inc.',
    downloadUrl: {
      arm64: 'https://services.gradle.org/distributions/gradle-9.0.0-bin.zip',
      x86_64: 'https://services.gradle.org/distributions/gradle-9.0.0-bin.zip',
    },
  },
  dotnet: {
    version: '8.0.408',
    distribution: '.NET SDK',
    publisher: 'Microsoft',
    downloadUrl: {
      arm64: 'https://download.visualstudio.microsoft.com/dotnet-sdk-8.0.408-linux-arm64.tar.gz',
      x86_64: 'https://download.visualstudio.microsoft.com/dotnet-sdk-8.0.408-linux-x64.tar.gz',
    },
  },
};

const withArticle = (name: string) => `${/^[aeiou]/i.test(name.trim()) ? 'an' : 'a'} ${name}`;
const CATEGORY_LABELS: Record<string, string> = {
  'language-sdk': 'Language SDK',
  'build-tool': 'Build tool',
  cli: 'CLI',
};
const TOOL_PROCESS_STEPS = [
  {
    label: 'Define',
    description: 'Choose the distribution, exact version, architecture, and download.',
  },
  {
    label: 'Build',
    description: 'CodeBuild creates the reusable tool artifact.',
  },
  {
    label: 'Check',
    description: 'Automatic functional and package checks run.',
  },
  {
    label: 'Publish',
    description: 'Make the version available to environments.',
  },
  {
    label: 'Recommend',
    description: 'Optionally make it the default for new environments.',
  },
] as const;

const presetDefaults = (
  preset: VerificationPreset,
  version: string,
  architecture: ToolArchitecture = 'arm64',
): {
  category: 'language-sdk' | 'build-tool' | 'cli';
  stripComponents: number;
  installerMode: 'generated' | 'script';
  installerScript: string;
  executables: ToolExecutable[];
  verification: ToolVerification;
  dependencies: string[];
  aptPackages: string;
  environmentVariables: string;
} => {
  const values: Record<
    VerificationPreset,
    {
      category: 'language-sdk' | 'build-tool' | 'cli';
      stripComponents: number;
      executables: ToolExecutable[];
      argv: string[];
      expected: string;
      dependencies?: string[];
      aptPackages?: string;
      environmentVariables?: string;
      installerScript?: string;
    }
  > = {
    generic: {
      category: 'cli',
      stripComponents: 1,
      executables: [{ name: 'tool', path: 'bin/tool' }],
      argv: ['tool', '--version'],
      expected: version,
    },
    java: {
      category: 'language-sdk',
      stripComponents: 1,
      executables: [
        { name: 'java', path: 'bin/java' },
        { name: 'javac', path: 'bin/javac' },
        { name: 'jar', path: 'bin/jar' },
      ],
      argv: ['java', '-version'],
      expected: version,
      environmentVariables: 'JAVA_HOME=${TOOL_ROOT}',
    },
    go: {
      category: 'language-sdk',
      stripComponents: 1,
      executables: [
        { name: 'go', path: 'bin/go' },
        { name: 'gofmt', path: 'bin/gofmt' },
      ],
      argv: ['go', 'version'],
      expected: `go${version}`,
      environmentVariables: 'GOROOT=${TOOL_ROOT}',
    },
    rust: {
      category: 'language-sdk',
      stripComponents: 1,
      executables: [
        { name: 'rustc', path: 'bin/rustc' },
        { name: 'cargo', path: 'bin/cargo' },
        { name: 'rustfmt', path: 'bin/rustfmt' },
      ],
      argv: ['rustc', '--version'],
      expected: version,
      aptPackages: 'build-essential=12.12',
      installerScript: rustInstallerScript(architecture),
    },
    maven: {
      category: 'build-tool',
      stripComponents: 1,
      executables: [{ name: 'mvn', path: 'bin/mvn' }],
      argv: ['mvn', '--version'],
      expected: version,
      dependencies: ['java'],
    },
    gradle: {
      category: 'build-tool',
      stripComponents: 1,
      executables: [{ name: 'gradle', path: 'bin/gradle' }],
      argv: ['gradle', '--version'],
      expected: version,
      dependencies: ['java'],
    },
    dotnet: {
      category: 'language-sdk',
      stripComponents: 0,
      executables: [{ name: 'dotnet', path: 'dotnet' }],
      argv: ['dotnet', '--version'],
      expected: version,
      environmentVariables: 'DOTNET_ROOT=${TOOL_ROOT}',
    },
  };
  const selected = values[preset];
  return {
    category: selected.category,
    stripComponents: selected.stripComponents,
    installerMode: selected.installerScript ? 'script' : 'generated',
    installerScript: selected.installerScript ?? '',
    executables: selected.executables,
    dependencies: selected.dependencies ?? [],
    aptPackages: selected.aptPackages ?? '',
    environmentVariables: selected.environmentVariables ?? '',
    verification: {
      preset,
      versionCommand: { argv: selected.argv, expected: selected.expected },
      script: '',
      files: [],
    },
  };
};

interface ToolForm {
  toolId: string;
  name: string;
  description: string;
  category: string;
  publisher: string;
  version: string;
  distribution: string;
  versionPublisher: string;
  architecture: ToolArchitecture;
  sourceUrl: string;
  preset: VerificationPreset;
  installerMode: 'generated' | 'script';
  stripComponents: number;
  installerScript: string;
  executables: string;
  dependencies: string[];
  aptPackages: string;
  environmentVariables: string;
  versionCommand: string;
  expectedVersion: string;
  verificationScript: string;
  verificationFiles: { path: string; content: string }[];
  publisherChecksum: string;
  publisherChecksumAlgorithm: 'sha256' | 'sha512';
  publisherEvidenceUrl: string;
}

interface Confirmation {
  title: string;
  description: string;
  details?: ReactNode;
  actionLabel: string;
  onConfirm: () => void;
}

const presetForTool = (tool?: ManagedTool | null): VerificationPreset => {
  const reference =
    tool?.versions.find((version) => version.versionId === tool.recommendedVersionId) ??
    tool?.versions[0];
  if (reference?.definition.verification.preset) {
    return reference.definition.verification.preset;
  }
  const identity = `${tool?.toolId ?? ''} ${tool?.name ?? ''}`.toLowerCase();
  if (/\b(java|jdk)\b/.test(identity)) return 'java';
  if (/\bmaven\b/.test(identity)) return 'maven';
  if (/\bgradle\b/.test(identity)) return 'gradle';
  if (/\brust\b/.test(identity)) return 'rust';
  if (/\bdotnet\b|(^|[^a-z0-9])\.net\b/.test(identity)) return 'dotnet';
  if (/\bgo\b/.test(identity)) return 'go';
  return 'generic';
};

const emptyForm = (tool?: ManagedTool | null): ToolForm => {
  const preset = presetForTool(tool);
  const defaults = presetDefaults(preset, '');
  const reference =
    tool?.versions.find((version) => version.versionId === tool.recommendedVersionId) ??
    tool?.versions[0];
  return {
    toolId: tool?.toolId ?? '',
    name: tool?.name ?? '',
    description: tool?.description ?? '',
    category: tool?.category ?? 'cli',
    publisher: tool?.publisher ?? '',
    version: '',
    distribution: reference?.definition.distribution ?? tool?.publisher ?? '',
    versionPublisher: '',
    architecture: 'arm64',
    sourceUrl: '',
    preset,
    installerMode: defaults.installerMode,
    stripComponents: defaults.stripComponents,
    installerScript: defaults.installerScript,
    executables: defaults.executables.map((entry) => `${entry.name}=${entry.path}`).join('\n'),
    dependencies: defaults.dependencies,
    aptPackages: defaults.aptPackages,
    environmentVariables: defaults.environmentVariables,
    versionCommand: defaults.verification.versionCommand.argv.join(' '),
    expectedVersion: '',
    verificationScript: '',
    verificationFiles: [],
    publisherChecksum: '',
    publisherChecksumAlgorithm: 'sha256',
    publisherEvidenceUrl: '',
  };
};

const formFromVersion = (tool: ManagedTool, version: ManagedToolVersion): ToolForm => ({
  toolId: tool.toolId,
  name: tool.name,
  description: tool.description,
  category: tool.category,
  publisher: tool.publisher,
  version: version.definition.version,
  distribution: version.definition.distribution ?? tool.publisher,
  versionPublisher: version.definition.publisher ?? tool.publisher,
  architecture: toolVersionArchitecture(version),
  sourceUrl: version.definition.source.url,
  preset: version.definition.verification.preset,
  installerMode: version.definition.installer.mode,
  stripComponents:
    version.definition.installer.mode === 'generated'
      ? version.definition.installer.stripComponents
      : 1,
  installerScript:
    version.definition.installer.mode === 'script' ? version.definition.installer.script : '',
  executables: version.definition.executables
    .map((entry) => `${entry.name}=${entry.path}`)
    .join('\n'),
  dependencies: version.definition.dependencies,
  aptPackages: version.definition.aptPackages
    .map((entry) => `${entry.name}=${entry.version}`)
    .join('\n'),
  environmentVariables: Object.entries(version.definition.environmentVariables)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n'),
  versionCommand: version.definition.verification.versionCommand.argv.join(' '),
  expectedVersion: version.definition.verification.versionCommand.expected,
  verificationScript: version.definition.verification.script,
  verificationFiles: version.definition.verification.files.map((entry) => ({ ...entry })),
  publisherChecksum: version.definition.source.expectedChecksum?.value ?? '',
  publisherChecksumAlgorithm: version.definition.source.expectedChecksum?.algorithm ?? 'sha256',
  publisherEvidenceUrl: version.definition.source.expectedChecksum?.evidenceUrl ?? '',
});

// A new tool family that starts from a version of another family, so a
// separately managed line (for example the previous major version) can be set
// up without reading the original's definition elsewhere. The family id is
// cleared so the platform derives a new one from the name, and what
// identifies the copied version (its exact version, expected version output
// and publisher checksum) is cleared so the new version states its own; the
// download URL is kept for the administrator to edit.
const cloneFormFromVersion = (tool: ManagedTool, version: ManagedToolVersion): ToolForm => ({
  ...formFromVersion(tool, version),
  toolId: '',
  name: `${tool.name} copy`,
  version: '',
  expectedVersion: '',
  publisherChecksum: '',
  publisherEvidenceUrl: '',
});

// Moves a form to another architecture. A preset installer script that still
// matches the previous architecture's preset is swapped for the new one; a
// hand-edited script is left alone.
const withArchitecture = (form: ToolForm, architecture: ToolArchitecture): ToolForm => {
  if (form.architecture === architecture) return form;
  const previousPreset = presetDefaults(form.preset, form.version, form.architecture);
  const presetScriptUnchanged =
    form.installerMode === 'script' &&
    previousPreset.installerMode === 'script' &&
    form.installerScript === previousPreset.installerScript;
  return {
    ...form,
    architecture,
    ...(presetScriptUnchanged
      ? {
          installerScript: presetDefaults(form.preset, form.version, architecture).installerScript,
        }
      : {}),
  };
};

const parsePairs = (value: string) =>
  value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf('=');
      return separator > 0
        ? [line.slice(0, separator).trim(), line.slice(separator + 1).trim()]
        : [line, ''];
    });

const definitionFromForm = (form: ToolForm, creatingTool: boolean): ToolVersionDefinition => ({
  schemaVersion: 1,
  version: form.version.trim(),
  // arm64 is the default and is never sent explicitly.
  ...(form.architecture === 'x86_64' ? { architecture: 'x86_64' as const } : {}),
  ...(form.distribution.trim() || form.name.trim()
    ? { distribution: form.distribution.trim() || form.name.trim() }
    : {}),
  ...(creatingTool
    ? form.publisher.trim()
      ? { publisher: form.publisher.trim() }
      : {}
    : form.versionPublisher.trim()
      ? { publisher: form.versionPublisher.trim() }
      : {}),
  source: {
    type: 'https',
    url: form.sourceUrl.trim(),
    ...(form.publisherChecksum.trim()
      ? {
          expectedChecksum: {
            algorithm: form.publisherChecksumAlgorithm,
            value: form.publisherChecksum.trim().toLowerCase(),
            ...(form.publisherEvidenceUrl.trim()
              ? { evidenceUrl: form.publisherEvidenceUrl.trim() }
              : {}),
          },
        }
      : {}),
  },
  installer:
    form.installerMode === 'script'
      ? { mode: 'script', script: form.installerScript }
      : { mode: 'generated', stripComponents: form.stripComponents },
  executables: parsePairs(form.executables).map(([name, path]) => ({ name, path })),
  dependencies: form.dependencies,
  aptPackages: parsePairs(form.aptPackages).map(([name, version]) => ({ name, version })),
  environmentVariables: Object.fromEntries(parsePairs(form.environmentVariables)),
  verification: {
    preset: form.preset,
    versionCommand: {
      argv: form.versionCommand
        .split(/\s+/)
        .map((part) => part.trim())
        .filter(Boolean),
      expected: form.expectedVersion.trim(),
    },
    script: form.verificationScript,
    files: form.verificationFiles,
  },
});

const VERSION_PATTERN = /^[0-9][0-9A-Za-z.+:~_-]*$/;
const CHECKSUM_PATTERN = {
  sha256: /^[a-f0-9]{64}$/i,
  sha512: /^[a-f0-9]{128}$/i,
};

const validateToolForm = (form: ToolForm, creatingTool: boolean) => {
  const issues: string[] = [];
  const example = PRESET_EXAMPLES[form.preset];
  if (creatingTool && !form.name.trim()) issues.push('Give the tool family a name.');
  if (!form.version.trim()) {
    issues.push('Enter the exact version.');
  } else if (!VERSION_PATTERN.test(form.version.trim())) {
    issues.push(`The version must start with a number, for example ${example.version}.`);
  }
  if (!creatingTool && !form.distribution.trim()) {
    issues.push(`Name the distribution, for example ${example.distribution}.`);
  }
  if (!creatingTool && !form.versionPublisher.trim()) {
    issues.push('Name the publisher for this distribution.');
  }
  if (!form.sourceUrl.trim()) {
    issues.push(`Add the ${ARCHITECTURE_LABELS[form.architecture]} download URL.`);
  } else {
    try {
      const source = new URL(form.sourceUrl.trim());
      if (source.protocol !== 'https:') issues.push('The download URL must use HTTPS.');
      if (source.username || source.password || source.hash || source.search) {
        issues.push('Use a direct download URL without credentials, fragments, or query values.');
      }
    } catch {
      issues.push('Enter a valid download URL.');
    }
  }
  if (
    form.publisherChecksum.trim() &&
    !CHECKSUM_PATTERN[form.publisherChecksumAlgorithm].test(form.publisherChecksum.trim())
  ) {
    issues.push(
      `The optional ${form.publisherChecksumAlgorithm.toUpperCase()} checksum must contain only the digest characters.`,
    );
  }
  if (!form.executables.trim()) issues.push('Advanced options need at least one executable.');
  if (!form.versionCommand.trim()) issues.push('Advanced options need a version command.');
  if (!form.expectedVersion.trim()) issues.push('Advanced options need expected version output.');
  if (form.installerMode === 'script' && !form.installerScript.trim()) {
    issues.push('Add the custom installer script or use standard archive extraction.');
  }
  return [...new Set(issues)];
};

const issueLabel = (path: string) => {
  if (path === 'version') return 'Version';
  if (path === 'distribution') return 'Distribution';
  if (path === 'publisher') return 'Publisher';
  if (path.startsWith('source.url')) return 'Download URL';
  if (path.startsWith('source.expectedChecksum')) return 'Publisher checksum';
  if (path.startsWith('installer')) return 'Archive installation';
  if (path.startsWith('executables')) return 'Executables';
  if (path.startsWith('dependencies')) return 'Dependencies';
  if (path.startsWith('aptPackages')) return 'Required packages';
  if (path.startsWith('environmentVariables')) return 'Environment variables';
  if (path.startsWith('verification')) return 'Verification';
  return path;
};

const toolErrorMessage = (reason: unknown) => {
  if (reason instanceof ApiError && Array.isArray(reason.body?.issues)) {
    const details = reason.body.issues
      .filter((entry): entry is { path: string; message: string } =>
        Boolean(
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { path?: unknown }).path === 'string' &&
          typeof (entry as { message?: unknown }).message === 'string',
        ),
      )
      .map((entry) => `${issueLabel(entry.path)}: ${entry.message}`);
    if (details.length)
      return `Check these fields:\n${details.map((item) => `• ${item}`).join('\n')}`;
  }
  return reason instanceof Error ? reason.message : 'Unable to save the tool version';
};

const scanUnavailable = (version: ManagedToolVersion) =>
  version.status === 'SECURITY_REVIEW' && isScanUnavailable(version);

// ECR could not scan the image (UNSUPPORTED), or no longer scans it
// (SCAN_ELIGIBILITY_EXPIRED): no finding was checked.
const isScanUnavailable = (version: ManagedToolVersion) =>
  version.scanFindings?.status === 'UNSUPPORTED' ||
  version.scanFindings?.status === 'SCAN_ELIGIBILITY_EXPIRED';
const scanExpired = (version: ManagedToolVersion) =>
  version.scanFindings?.status === 'SCAN_ELIGIBILITY_EXPIRED';

// What ECR answered, without the error class name and in sentence case.
const scanUnavailableReason = (version: ManagedToolVersion) => {
  if (scanExpired(version)) {
    return 'ECR no longer scans this image because its scan eligibility expired.';
  }
  const reason = (version.scanFindings?.description ?? '')
    .replace(/^\w+Error:\s*/, '')
    .trim()
    .replace(/\.$/, '');
  // Lower-case the first word, but not an acronym such as "OS".
  const [first = '', ...rest] = reason.split(' ');
  const lead = first === first.toUpperCase() ? first : first.toLowerCase();
  return reason
    ? `ECR could not scan this image: ${[lead, ...rest].join(' ')}.`
    : 'ECR could not scan this image.';
};

// What the administrator can do about it, shown with the status.
const scanUnavailableActions = (version: ManagedToolVersion) =>
  scanExpired(version)
    ? 'Rebuild the version to build and scan a new image, or continue without a scan.'
    : 'This is a scan limitation, not a detected vulnerability. The platform checks the scan again periodically, for example after enhanced scanning is turned on in the ECR registry settings. You can also rebuild the version or continue without a scan.';

const toolStatusKey = (version: ManagedToolVersion): ToolStatusKey =>
  scanUnavailable(version)
    ? scanExpired(version)
      ? 'SCAN_EXPIRED'
      : 'SCAN_UNAVAILABLE'
    : version.status;

const toolStatusTone = (version: ManagedToolVersion) =>
  getStatus('tool', toolStatusKey(version)).tone;

const latestToolVersion = (tool: ManagedTool) => tool.versions[0] ?? null;

const filterTool = (tool: ManagedTool, filter: ToolFilter) => {
  if (filter === 'all') return true;
  const status = latestToolVersion(tool)?.status;
  if (filter === 'attention') return status === 'SECURITY_REVIEW' || status === 'FAILED';
  if (filter === 'progress') return Boolean(status && ACTIVE_STATUSES.has(status));
  return status === 'PUBLISHED';
};

const toolSidebarTask = (tool: ManagedTool, version: ManagedToolVersion | null) => {
  if (!version) return 'Add the first version';
  if (version.status === 'DRAFT') return 'Build and verify this version';
  if (version.status === 'QUEUED') return 'Waiting for the build';
  if (version.status === 'BUILDING') return 'Building and verifying version';
  if (version.status === 'SCANNING') return 'Scanning tool image packages';
  if (version.status === 'SECURITY_REVIEW') {
    if (scanExpired(version)) return 'Rebuild to scan a new image';
    return isScanUnavailable(version) ? 'Review the scan limitation' : 'Review security findings';
  }
  if (version.status === 'READY') return 'Publish this version';
  if (version.status === 'PUBLISHED') {
    return isRecommended(tool, version)
      ? 'Recommended for new environments'
      : 'Available to environments';
  }
  if (version.status === 'FAILED') return 'Correct or retry the failed build';
  return 'Review version status';
};

function ToolStatus({ version }: { version: ManagedToolVersion }) {
  return <StatusPill kind="tool" status={toolStatusKey(version)} className="shrink-0" />;
}

const ecrConsoleUrl = (imageUri?: string | null) => {
  const match = imageUri?.match(
    /^(?<account>\d{12})\.dkr\.ecr\.(?<region>[a-z0-9-]+)\.amazonaws\.com\/(?<repository>[^:@]+)/,
  );
  if (!match?.groups) return null;
  return `https://${match.groups.region}.console.aws.amazon.com/ecr/repositories/private/${match.groups.account}/${match.groups.repository}?region=${match.groups.region}`;
};

function ToolLifecycle({
  version,
  recommended,
}: {
  version: ManagedToolVersion;
  recommended: boolean;
}) {
  const scanUnsupported = isScanUnavailable(version);
  const counts = version.scanFindings?.severityCounts ?? {};
  const critical = Number(counts.CRITICAL ?? 0);
  const high = Number(counts.HIGH ?? 0);
  const waiting = ACTIVE_STATUSES.has(version.status);
  const activeIndex =
    version.status === 'DRAFT'
      ? 0
      : ['QUEUED', 'BUILDING'].includes(version.status)
        ? 1
        : ['SCANNING', 'SECURITY_REVIEW'].includes(version.status)
          ? 2
          : version.status === 'READY'
            ? 3
            : version.status === 'PUBLISHED' && !recommended
              ? 4
              : version.status === 'FAILED'
                ? version.imageDigest
                  ? 2
                  : 1
                : -1;
  const completed = [
    version.status !== 'DRAFT',
    Boolean(version.imageDigest),
    ['READY', 'PUBLISHED'].includes(version.status),
    version.status === 'PUBLISHED',
    recommended,
  ];
  const stages = TOOL_PROCESS_STEPS;
  const ecrUrl = ecrConsoleUrl(version.imageUri);
  const tone = toolStatusTone(version);
  const StatusIcon = getStatus('tool', toolStatusKey(version)).icon;

  const statusMessage =
    version.status === 'DRAFT'
      ? 'The definition is ready. Start the build when the download URL and version look correct.'
      : ['QUEUED', 'BUILDING'].includes(version.status)
        ? 'CodeBuild is downloading the source and creating the reusable tool artifact.'
        : version.status === 'SCANNING'
          ? 'The image was built. ECR is checking its operating-system packages.'
          : version.status === 'SECURITY_REVIEW' && scanUnsupported
            ? `${scanUnavailableReason(version)} ${scanUnavailableActions(version)}`
            : version.status === 'SECURITY_REVIEW' && version.scanFindings?.incomplete
              ? `The part of the scan the platform read holds ${critical} Critical and ${high} High package findings, and the unread findings may include more. Review the complete findings before continuing.`
              : version.status === 'SECURITY_REVIEW'
                ? `ECR found ${critical} Critical and ${high} High package findings. Review them before continuing.`
                : version.status === 'READY'
                  ? 'Build and checks are complete. Publish this version to make it available.'
                  : version.status === 'PUBLISHED' && !recommended
                    ? 'Published versions can be selected explicitly. Make this recommended to use it by default.'
                    : version.status === 'PUBLISHED'
                      ? 'This is the recommended published version for the tool family.'
                      : version.failure?.detail ||
                        'The last attempt needs attention before continuing.';

  return (
    <div className="rounded-xl border bg-card px-3 py-3">
      <div className="grid grid-cols-5 gap-1">
        {stages.map((stage, index) => {
          const active = activeIndex === index;
          return (
            <div key={stage.label} className="relative min-w-0 px-1 text-center">
              {index > 0 && <span className="absolute right-1/2 top-3.5 h-px w-full bg-border" />}
              <span
                className={cn(
                  'relative z-10 mx-auto flex h-6 w-6 items-center justify-center rounded-full border bg-background',
                  completed[index] &&
                    'border-agent-success bg-agent-success text-primary-foreground',
                  active &&
                    !completed[index] &&
                    'border-primary bg-primary text-primary-foreground',
                )}
              >
                {completed[index] ? (
                  <Check className="h-3.5 w-3.5" />
                ) : active && waiting ? (
                  <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />
                ) : (
                  <Circle className="h-3 w-3" />
                )}
              </span>
              <span
                className={cn(
                  'mt-1.5 block truncate text-2xs text-muted-foreground',
                  active && 'font-medium text-foreground',
                )}
              >
                {stage.label}
              </span>
            </div>
          );
        })}
      </div>

      <div
        data-tone={tone}
        className={cn(
          'mt-3 flex flex-col gap-3 rounded-lg border border-transparent bg-muted/20 p-2.5 sm:flex-row sm:items-center sm:justify-between',
          tone === 'danger' && 'border-destructive/30 bg-destructive/5',
          tone === 'warning' && 'border-warning/30 bg-warning/10',
        )}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <StatusIcon
            aria-hidden="true"
            className={cn(
              'mt-0.5 h-4 w-4 shrink-0',
              TONE_CLASSES[tone].text,
              waiting && 'motion-safe:animate-spin',
            )}
          />
          <p className="text-xs leading-relaxed text-foreground">{statusMessage}</p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {version.buildLogUrl && (
            <Button size="sm" variant="outline" asChild>
              <a href={version.buildLogUrl} target="_blank" rel="noreferrer">
                CodeBuild logs <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </Button>
          )}
          {ecrUrl && version.imageDigest && (
            <Button size="sm" variant="outline" asChild>
              <a href={ecrUrl} target="_blank" rel="noreferrer">
                Open image in AWS <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

const SOURCE_TRUST_LABELS = {
  PLATFORM_PINNED: 'Platform pinned',
  PUBLISHER_VERIFIED: 'Publisher verified',
} as const;

function VersionEvidence({ version }: { version: ManagedToolVersion }) {
  // Same order as the accept preview.
  const findings = sortedFindings(version.scanFindings?.findings ?? []);
  const incomplete = version.scanFindings?.incomplete === true;
  const findingsNote = scanFindingsNote(
    version.scanFindings,
    Boolean(version.securityFindingsAcceptedAt),
  );
  const imageFindingsUrl = ecrImageConsoleUrl(version.imageUri, version.imageDigest);
  const scanUnsupported = isScanUnavailable(version);
  const scanLimitationAccepted =
    scanUnsupported &&
    (version.verification?.securityScan === 'ACCEPTED' ||
      Boolean(version.securityFindingsAcceptedAt));
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl border p-3">
          <p className="text-2xs font-medium text-muted-foreground">Source</p>
          <p className="mt-2 text-xs font-medium">
            {version.source ? SOURCE_TRUST_LABELS[version.source.trustLevel] : 'Waiting for build'}
          </p>
          {version.source && (
            <>
              <p className="mt-1 text-2xs text-muted-foreground">Download complete</p>
              <a
                href={version.source.requestedUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-1 inline-flex items-center gap-1 text-2xs text-primary hover:underline"
              >
                View download <ExternalLink className="h-3 w-3" />
              </a>
            </>
          )}
        </div>
        <div className="rounded-xl border p-3">
          <p className="text-2xs font-medium text-muted-foreground">Artifact</p>
          <p className="mt-2 text-xs font-medium">
            {version.imageDigest ? 'Image created' : 'Waiting for build'}
          </p>
          {version.imageSizeBytes ? (
            <p className="mt-1 font-mono text-2xs text-muted-foreground">
              {(version.imageSizeBytes / 1024 / 1024).toFixed(1)} MiB
            </p>
          ) : null}
        </div>
        <div className="rounded-xl border p-3">
          <p className="text-2xs font-medium text-muted-foreground">Functional check</p>
          <p className="mt-2 text-xs font-medium">
            {version.verification ? 'Passed' : 'Waiting for checks'}
          </p>
          {scanUnsupported && scanLimitationAccepted && (
            <p className="mt-1 text-2xs text-muted-foreground">
              Automated package scan was unavailable and reviewed.
            </p>
          )}
        </div>
      </div>
      {findingsNote && (
        <div
          className={cn(
            'rounded border p-3 text-[11px]',
            incomplete
              ? 'border-amber-500/40 bg-amber-500/5 text-amber-900 dark:text-amber-200'
              : 'text-muted-foreground',
          )}
        >
          <p>{findingsNote}</p>
          {imageFindingsUrl && (
            <a
              href={imageFindingsUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-1.5 inline-flex items-center gap-1 text-primary hover:underline"
            >
              View all findings in ECR <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      )}
      {findings.length > 0 && (
        <div className="divide-y overflow-hidden rounded border">
          {findings.map((finding, index) => (
            <div
              key={`${finding.id}-${index}`}
              className="grid gap-2 px-3 py-2 text-2xs sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]"
            >
              <Badge
                variant="outline"
                size="sm"
                className={cn('w-fit border-transparent', severityClass(finding.severity))}
              >
                {severityLabel(finding.severity)}
              </Badge>
              <span className="truncate font-mono">{finding.id}</span>
              {httpsHref(finding.uri) ? (
                <a
                  href={httpsHref(finding.uri) ?? undefined}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-primary hover:underline"
                >
                  {finding.packageName ?? 'Unknown package'}
                  {finding.packageVersion ? ` ${finding.packageVersion}` : ''}
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : (
                <span className="font-mono text-muted-foreground">
                  {finding.packageName ?? 'Unknown package'}
                  {finding.packageVersion ? ` ${finding.packageVersion}` : ''}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {version.securityFindingsAcceptedAt && (
        <p className="text-2xs text-muted-foreground">
          {scanUnsupported ? 'Automated scan limitation' : 'Package findings'} reviewed by{' '}
          {version.securityFindingsAcceptedBy ?? 'an administrator'}{' '}
          <RelativeTime value={version.securityFindingsAcceptedAt} />.
        </p>
      )}
      {(version.source || version.imageDigest || version.scanFindings) && (
        <Disclosure
          title="Technical details"
          contentClassName="space-y-2 font-mono text-2xs text-muted-foreground"
        >
          {version.source && <p className="break-all">Source SHA-256: {version.source.sha256}</p>}
          {version.imageDigest && <p className="break-all">Image: {version.imageDigest}</p>}
          {version.scanFindings?.status && <p>Scan status: {version.scanFindings.status}</p>}
          {typeof version.verification?.runtimeCompatibilityVersion === 'string' && (
            <p>Runtime contract: {String(version.verification.runtimeCompatibilityVersion)}</p>
          )}
        </Disclosure>
      )}
      {version.failure && (
        <div className="border-l-2 border-destructive/60 pl-3 text-xs text-destructive">
          <div className="font-medium">{version.failure.reason ?? 'Build failed'}</div>
          {version.failure.detail && <div className="mt-1">{version.failure.detail}</div>}
        </div>
      )}
    </div>
  );
}

function VersionDetails({ tool, version }: { tool: ManagedTool; version: ManagedToolVersion }) {
  const needsEvidence =
    version.status === 'FAILED' ||
    (version.status === 'SECURITY_REVIEW' && !isScanUnavailable(version));
  const [open, setOpen] = useState(needsEvidence);

  useEffect(() => {
    if (needsEvidence) setOpen(true);
  }, [needsEvidence]);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="overflow-hidden rounded-xl border">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            aria-label="Details and evidence"
            className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
          >
            <span>
              <span className="block text-xs font-semibold">Details and evidence</span>
              <span className="mt-0.5 block text-2xs text-muted-foreground">
                Source, image, checks, and technical metadata.
              </span>
            </span>
            <ChevronDown
              className={cn(
                'h-4 w-4 shrink-0 text-muted-foreground transition-transform',
                open && 'rotate-180',
              )}
            />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="space-y-3 border-t bg-muted/[0.03] p-3">
            <div className="grid gap-3 rounded-lg border bg-background p-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <p className="text-muted-foreground">Distribution</p>
                <p className="mt-1 font-medium">
                  {version.definition.distribution ??
                    version.definition.publisher ??
                    tool.publisher}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground">Publisher</p>
                <p className="mt-1 font-medium">{version.definition.publisher ?? tool.publisher}</p>
              </div>
              <div>
                <p className="text-muted-foreground">Version</p>
                <p className="mt-1 font-mono">{version.definition.version}</p>
              </div>
              <div>
                <p className="text-muted-foreground">Tool type</p>
                <p className="mt-1 font-medium">
                  {PRESET_LABELS[version.definition.verification.preset]}
                </p>
              </div>
            </div>
            <VersionEvidence version={version} />
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

function ToolVersionForm({
  form,
  tools,
  creatingTool,
  editing,
  cloneOf,
  x86_64Available,
  disabled,
  onChange,
  onCancel,
  onSubmit,
}: {
  form: ToolForm;
  tools: ManagedTool[];
  creatingTool: boolean;
  editing: boolean;
  // The distribution and version a new version was cloned from, if any.
  cloneOf?: string | null;
  // Whether this deployment publishes an amd64 core to build x86_64 tools on.
  x86_64Available: boolean;
  disabled: boolean;
  onChange: (value: ToolForm) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  // A clone opens the advanced options so the copied definition can be read.
  const [advancedOpen, setAdvancedOpen] = useState(editing || Boolean(cloneOf));
  const issues = validateToolForm(form, creatingTool);
  const example = PRESET_EXAMPLES[form.preset];
  const typeLabel = PRESET_LABELS[form.preset];
  const applyPreset = (preset: VerificationPreset) => {
    const defaults = presetDefaults(preset, form.version, form.architecture);
    onChange({
      ...form,
      preset,
      ...(creatingTool ? { category: defaults.category } : {}),
      installerMode: defaults.installerMode,
      installerScript: defaults.installerScript,
      stripComponents: defaults.stripComponents,
      executables: defaults.executables.map((entry) => `${entry.name}=${entry.path}`).join('\n'),
      dependencies: defaults.dependencies,
      aptPackages: defaults.aptPackages,
      environmentVariables: defaults.environmentVariables,
      versionCommand: defaults.verification.versionCommand.argv.join(' '),
      expectedVersion: defaults.verification.versionCommand.expected,
    });
  };
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">
          {creatingTool
            ? cloneOf
              ? `New tool family from ${cloneOf}`
              : 'New tool family'
            : editing
              ? `Edit ${form.name} ${form.version}`
              : `Add ${withArticle(form.name)} distribution or version`}
        </h3>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>

      <ProcessOverview steps={[...TOOL_PROCESS_STEPS]} />

      {!creatingTool && !editing && (
        <Alert tone="info">
          <AlertDescription className="text-2xs">
            Alternatives that provide the same capability belong in this tool family.{' '}
            {example.alternative
              ? `For example, add ${example.alternative} here as another ${typeLabel} distribution, then publish it and make it recommended.`
              : `For example, add a newer ${typeLabel} version here, then publish it and make it recommended.`}{' '}
            {typeLabel} settings are applied automatically.
          </AlertDescription>
        </Alert>
      )}

      {creatingTool && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="tool-name" className="text-xs">
                Name
              </Label>
              <Input
                id="tool-name"
                value={form.name}
                onChange={(event) => onChange({ ...form, name: event.target.value })}
                placeholder=".NET SDK"
                disabled={disabled}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tool-publisher" className="text-xs">
                Publisher
              </Label>
              <Input
                id="tool-publisher"
                value={form.publisher}
                onChange={(event) => onChange({ ...form, publisher: event.target.value })}
                placeholder="Microsoft"
                disabled={disabled}
              />
            </div>
          </div>
          <Disclosure
            title="Family details (optional)"
            defaultOpen={Boolean(cloneOf)}
            contentClassName="grid gap-3 sm:grid-cols-2"
          >
            <div className="space-y-1.5">
              <Label htmlFor="tool-id" className="text-xs">
                ID
              </Label>
              <Input
                id="tool-id"
                value={form.toolId}
                onChange={(event) => onChange({ ...form, toolId: event.target.value })}
                placeholder="Generated from the name"
                disabled={disabled}
                className="font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tool-category" className="text-xs">
                Category
              </Label>
              <Select
                value={form.category}
                onValueChange={(category) => onChange({ ...form, category })}
                disabled={disabled}
              >
                <SelectTrigger id="tool-category">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="language-sdk">Language SDK</SelectItem>
                  <SelectItem value="build-tool">Build tool</SelectItem>
                  <SelectItem value="cli">CLI</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="tool-description" className="text-xs">
                Description
              </Label>
              <Input
                id="tool-description"
                value={form.description}
                onChange={(event) => onChange({ ...form, description: event.target.value })}
                disabled={disabled}
              />
            </div>
          </Disclosure>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        {!creatingTool && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="tool-distribution" className="text-xs">
                Distribution
              </Label>
              <Input
                id="tool-distribution"
                value={form.distribution}
                onChange={(event) => onChange({ ...form, distribution: event.target.value })}
                placeholder={example.distribution}
                disabled={disabled}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tool-version-publisher" className="text-xs">
                Publisher
              </Label>
              <Input
                id="tool-version-publisher"
                value={form.versionPublisher}
                onChange={(event) => onChange({ ...form, versionPublisher: event.target.value })}
                placeholder={example.publisher}
                disabled={disabled}
              />
            </div>
          </>
        )}
        {(creatingTool || editing) && (
          <div className="space-y-1.5">
            <Label htmlFor="tool-preset" className="text-xs">
              Tool type
            </Label>
            <Select
              value={form.preset}
              onValueChange={(value) => applyPreset(value as VerificationPreset)}
              disabled={disabled}
            >
              <SelectTrigger id="tool-preset">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRESETS.map((preset) => (
                  <SelectItem key={preset} value={preset}>
                    {PRESET_LABELS[preset]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="tool-version" className="text-xs">
            Exact version
          </Label>
          <Input
            id="tool-version"
            value={form.version}
            onChange={(event) => {
              const version = event.target.value;
              const defaults = presetDefaults(form.preset, version);
              onChange({
                ...form,
                version,
                expectedVersion: defaults.verification.versionCommand.expected,
              });
            }}
            placeholder={example.version}
            disabled={disabled || editing}
            className="font-mono"
          />
        </div>
        {(x86_64Available || form.architecture === 'x86_64') && (
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="tool-architecture" className="text-xs">
              Architecture
            </Label>
            <Select
              value={form.architecture}
              onValueChange={(architecture) =>
                onChange(withArchitecture(form, architecture as ToolArchitecture))
              }
              disabled={disabled || editing}
            >
              <SelectTrigger id="tool-architecture" className="h-9 max-w-xs text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="arm64">arm64 (microVMs and arm64 Instances)</SelectItem>
                <SelectItem value="x86_64">x86_64 (x86_64 Instances)</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-2xs text-muted-foreground">
              Each architecture is a separate version with its own download, checksum, build, and
              security review. Add the other architecture as another version of this tool.
            </p>
          </div>
        )}
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="tool-source" className="text-xs">
            {ARCHITECTURE_LABELS[form.architecture]} download URL
          </Label>
          <Input
            id="tool-source"
            type="url"
            value={form.sourceUrl}
            onChange={(event) => onChange({ ...form, sourceUrl: event.target.value })}
            placeholder={example.downloadUrl[form.architecture]}
            disabled={disabled}
            className="font-mono text-xs"
          />
          <p className="text-2xs text-muted-foreground">
            Use the publisher's direct `.tar.gz` or `.zip` download. The platform stores the exact
            file, builds it, and runs the checks automatically.
          </p>
        </div>
      </div>

      <Alert tone="neutral" icon={<CheckCircle2 />}>
        <AlertDescription className="text-2xs">
          For standard Java, Go, Rust, Maven, Gradle, and .NET archives, these fields are normally
          enough. Open Advanced options only when the archive layout or verification is unusual.
        </AlertDescription>
      </Alert>

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <section className="rounded-xl border">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
            >
              <span>
                <span className="block text-xs font-semibold">Advanced options</span>
                <span className="mt-0.5 block text-2xs text-muted-foreground">
                  Only for non-standard archives or custom runtime requirements.
                </span>
              </span>
              <ChevronDown
                className={cn(
                  'h-4 w-4 text-muted-foreground transition-transform',
                  advancedOpen && 'rotate-180',
                )}
              />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="space-y-4 border-t p-4">
              <Disclosure
                title="Publisher integrity details (optional)"
                defaultOpen={Boolean(cloneOf)}
                contentClassName="grid gap-3 sm:grid-cols-[140px_minmax(0,1fr)]"
              >
                <Select
                  value={form.publisherChecksumAlgorithm}
                  onValueChange={(value) =>
                    onChange({
                      ...form,
                      publisherChecksumAlgorithm: value as 'sha256' | 'sha512',
                    })
                  }
                  disabled={disabled}
                >
                  <SelectTrigger aria-label="Checksum algorithm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sha256">SHA-256</SelectItem>
                    <SelectItem value="sha512">SHA-512</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  aria-label="Publisher checksum"
                  value={form.publisherChecksum}
                  onChange={(event) => onChange({ ...form, publisherChecksum: event.target.value })}
                  placeholder="Optional published digest"
                  disabled={disabled}
                  className="font-mono text-xs"
                />
                <Input
                  aria-label="Checksum evidence URL"
                  value={form.publisherEvidenceUrl}
                  onChange={(event) =>
                    onChange({ ...form, publisherEvidenceUrl: event.target.value })
                  }
                  placeholder="https://publisher.example/checksums.txt"
                  disabled={disabled}
                  className="font-mono text-xs sm:col-span-2"
                />
                <p className="text-2xs text-muted-foreground sm:col-span-2">
                  When both values are supplied and independently match, the version is marked
                  Publisher verified. Otherwise it is still securely pinned to the platform-computed
                  SHA-256.
                </p>
              </Disclosure>

              <div className="space-y-3 rounded border p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-medium">Generated archive installation</p>
                    <p className="text-2xs text-muted-foreground">
                      Extract the verified archive without executing publisher code.
                    </p>
                  </div>
                  <Switch
                    aria-label="Use custom installer"
                    checked={form.installerMode === 'script'}
                    onCheckedChange={(checked) =>
                      onChange({ ...form, installerMode: checked ? 'script' : 'generated' })
                    }
                    disabled={disabled}
                  />
                </div>
                {form.installerMode === 'generated' ? (
                  <div className="max-w-40 space-y-1.5">
                    <Label htmlFor="tool-strip-components" className="text-xs">
                      Root folders to remove
                    </Label>
                    <Input
                      id="tool-strip-components"
                      type="number"
                      min={0}
                      max={4}
                      value={form.stripComponents}
                      onChange={(event) =>
                        onChange({ ...form, stripComponents: Number(event.target.value) })
                      }
                      disabled={disabled}
                    />
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <Label htmlFor="tool-installer" className="text-xs">
                      Sandboxed Bash installer
                    </Label>
                    <Textarea
                      id="tool-installer"
                      value={form.installerScript}
                      onChange={(event) =>
                        onChange({ ...form, installerScript: event.target.value })
                      }
                      placeholder={'#!/usr/bin/env bash\nset -Eeuo pipefail\n...'}
                      disabled={disabled}
                      className="min-h-40 font-mono text-xs"
                    />
                    <p className="text-2xs text-muted-foreground">
                      Runs without AWS credentials, metadata access, host mounts, Docker access, or
                      private network access. Public internet downloads are permitted and make the
                      script non-reproducible; the resulting artifact digest remains immutable.
                    </p>
                  </div>
                )}
              </div>

              <Disclosure
                title="Executables, dependencies, and custom verification"
                defaultOpen={Boolean(cloneOf)}
                contentClassName="grid gap-4 lg:grid-cols-2"
              >
                <div className="space-y-1.5">
                  <Label htmlFor="tool-executables" className="text-xs">
                    Exposed executables
                  </Label>
                  <Textarea
                    id="tool-executables"
                    value={form.executables}
                    onChange={(event) => onChange({ ...form, executables: event.target.value })}
                    disabled={disabled}
                    className="min-h-28 font-mono text-xs"
                  />
                </div>
                <div className="space-y-2">
                  <Label className="text-xs">Tool dependencies</Label>
                  {tools.length ? (
                    <div className="flex flex-wrap gap-2">
                      {tools.map((tool) => (
                        <Button
                          key={tool.toolId}
                          type="button"
                          size="sm"
                          variant={form.dependencies.includes(tool.toolId) ? 'default' : 'outline'}
                          disabled={disabled || tool.toolId === form.toolId}
                          onClick={() =>
                            onChange({
                              ...form,
                              dependencies: form.dependencies.includes(tool.toolId)
                                ? form.dependencies.filter((value) => value !== tool.toolId)
                                : [...form.dependencies, tool.toolId],
                            })
                          }
                        >
                          {tool.name}
                        </Button>
                      ))}
                    </div>
                  ) : (
                    <p className="text-2xs text-muted-foreground">No catalog dependencies</p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tool-apt" className="text-xs">
                    Required apt packages
                  </Label>
                  <Textarea
                    id="tool-apt"
                    value={form.aptPackages}
                    onChange={(event) => onChange({ ...form, aptPackages: event.target.value })}
                    placeholder="package=exact-version"
                    disabled={disabled}
                    className="min-h-24 font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tool-environment" className="text-xs">
                    Environment variables
                  </Label>
                  <Textarea
                    id="tool-environment"
                    value={form.environmentVariables}
                    onChange={(event) =>
                      onChange({ ...form, environmentVariables: event.target.value })
                    }
                    placeholder="TOOL_HOME=${TOOL_ROOT}"
                    disabled={disabled}
                    className="min-h-24 font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tool-version-command" className="text-xs">
                    Version command
                  </Label>
                  <Input
                    id="tool-version-command"
                    value={form.versionCommand}
                    onChange={(event) => onChange({ ...form, versionCommand: event.target.value })}
                    disabled={disabled}
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tool-version-output" className="text-xs">
                    Expected output
                  </Label>
                  <Input
                    id="tool-version-output"
                    value={form.expectedVersion}
                    onChange={(event) => onChange({ ...form, expectedVersion: event.target.value })}
                    disabled={disabled}
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5 lg:col-span-2">
                  <Label htmlFor="tool-verifier" className="text-xs">
                    Additional networkless verification
                  </Label>
                  <Textarea
                    id="tool-verifier"
                    value={form.verificationScript}
                    onChange={(event) =>
                      onChange({ ...form, verificationScript: event.target.value })
                    }
                    disabled={disabled}
                    className="min-h-28 font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5 lg:col-span-2">
                  <div className="flex items-center justify-between gap-3">
                    <Label className="text-xs">Verification fixture files</Label>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled || form.verificationFiles.length >= 32}
                      onClick={() =>
                        onChange({
                          ...form,
                          verificationFiles: [...form.verificationFiles, { path: '', content: '' }],
                        })
                      }
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add File
                    </Button>
                  </div>
                  {form.verificationFiles.length ? (
                    <div className="divide-y rounded border">
                      {form.verificationFiles.map((file, index) => (
                        <div key={index} className="space-y-2 p-3">
                          <div className="flex items-center gap-2">
                            <Input
                              aria-label={`Verification file ${index + 1} path`}
                              value={file.path}
                              onChange={(event) =>
                                onChange({
                                  ...form,
                                  verificationFiles: form.verificationFiles.map(
                                    (entry, entryIndex) =>
                                      entryIndex === index
                                        ? { ...entry, path: event.target.value }
                                        : entry,
                                  ),
                                })
                              }
                              placeholder="project/expected.txt"
                              disabled={disabled}
                              className="font-mono text-xs"
                            />
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              title="Remove fixture"
                              disabled={disabled}
                              onClick={() =>
                                onChange({
                                  ...form,
                                  verificationFiles: form.verificationFiles.filter(
                                    (_, entryIndex) => entryIndex !== index,
                                  ),
                                })
                              }
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                          <Textarea
                            aria-label={`Verification file ${index + 1} content`}
                            value={file.content}
                            onChange={(event) =>
                              onChange({
                                ...form,
                                verificationFiles: form.verificationFiles.map(
                                  (entry, entryIndex) =>
                                    entryIndex === index
                                      ? { ...entry, content: event.target.value }
                                      : entry,
                                ),
                              })
                            }
                            disabled={disabled}
                            className="min-h-28 font-mono text-xs"
                          />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-2xs text-muted-foreground">
                      Optional text files mounted read-only for custom networkless verification.
                    </p>
                  )}
                </div>
              </Disclosure>
            </div>
          </CollapsibleContent>
        </section>
      </Collapsible>

      {issues.length > 0 && (
        <Alert tone="neutral" title="Before starting the build">
          <ul className="space-y-1 text-xs text-muted-foreground">
            {issues.map((issue) => (
              <li key={issue} className="flex items-start gap-1.5">
                <span aria-hidden="true">•</span>
                <span>{issue}</span>
              </li>
            ))}
          </ul>
        </Alert>
      )}

      <Button
        size="sm"
        className="gap-1.5"
        disabled={disabled || issues.length > 0}
        onClick={onSubmit}
      >
        {disabled ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Hammer />}
        {editing ? 'Save and rebuild' : 'Create and start build'}
      </Button>
    </div>
  );
}

const TOOLS_POLL_MS = 8000;
// The list another visit already read renders in the first frame; the mount
// read revalidates it (no request while fresh).
const cachedTools = () => {
  const snapshot = queryClient.getQueryState<ManagedTool[]>(qk.tools(false));
  return snapshot?.data;
};

export function ToolsRegistry() {
  const [tools, setTools] = useState<ManagedTool[]>(() => cachedTools() ?? []);
  const [selectedToolId, setSelectedToolId] = useState<string | null>(
    () => cachedTools()?.[0]?.toolId ?? null,
  );
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [creatingTool, setCreatingTool] = useState(false);
  const [creatingVersion, setCreatingVersion] = useState(false);
  const [editingVersionId, setEditingVersionId] = useState<string | null>(null);
  const [cloneOf, setCloneOf] = useState<string | null>(null);
  const [form, setForm] = useState<ToolForm>(emptyForm());
  const [loading, setLoading] = useState(() => cachedTools() === undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<ToolFilter>('all');
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  // x86_64 tool authoring is offered only when the deployment publishes an
  // amd64 core. Best-effort: a failed probe hides the option (safe default).
  const [x86_64Available, setX86_64Available] = useState(false);

  useEffect(() => {
    let active = true;
    environmentsService
      .capabilities()
      .then((capabilities) => {
        if (active) setX86_64Available(Boolean(capabilities?.amd64CoreImage));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const applyList = useCallback(
    (values: ManagedTool[], preferredToolId?: string, preferredVersionId?: string) => {
      setTools(values);
      setSelectedToolId((current) => {
        const candidate = preferredToolId ?? current;
        return candidate && values.some((tool) => tool.toolId === candidate)
          ? candidate
          : (values[0]?.toolId ?? null);
      });
      if (preferredVersionId) setSelectedVersionId(preferredVersionId);
      return values;
    },
    [],
  );
  const load = useCallback(
    async (
      preferredToolId?: string,
      preferredVersionId?: string,
      mode: FetchMode = { staleTime: 0 },
    ) =>
      applyList(
        await queryClient.fetchQuery({ ...toolsQuery(), ...mode }),
        preferredToolId,
        preferredVersionId,
      ),
    [applyList],
  );

  useEffect(() => {
    void load(undefined, undefined, {})
      .catch((reason) =>
        setError(reason instanceof Error ? reason.message : 'Failed to load tools'),
      )
      .finally(() => setLoading(false));
  }, [load]);

  const selectedTool = useMemo(
    () => tools.find((tool) => tool.toolId === selectedToolId) ?? null,
    [selectedToolId, tools],
  );
  const selectedVersion = useMemo(
    () =>
      selectedTool?.versions.find((version) => version.versionId === selectedVersionId) ??
      selectedTool?.versions[0] ??
      null,
    [selectedTool, selectedVersionId],
  );
  const showListControls = tools.length >= LIST_CONTROLS_MIN_ITEMS;
  const filteredTools = useMemo(() => {
    if (!showListControls) return tools;
    const query = search.trim().toLowerCase();
    return tools.filter(
      (tool) =>
        filterTool(tool, filter) &&
        (!query ||
          tool.name.toLowerCase().includes(query) ||
          tool.toolId.toLowerCase().includes(query) ||
          tool.description.toLowerCase().includes(query) ||
          tool.publisher.toLowerCase().includes(query)),
    );
  }, [filter, search, showListControls, tools]);
  const missingDependencies = useMemo(
    () =>
      (selectedVersion?.definition.dependencies ?? []).filter((toolId) => {
        // Dependencies resolve to the recommendation for the same architecture.
        const dependency = tools.find((tool) => tool.toolId === toolId);
        const recommendedId = selectedVersion
          ? recommendedIdFor(dependency, toolVersionArchitecture(selectedVersion))
          : null;
        return !dependency?.versions.some(
          (version) => version.versionId === recommendedId && version.status === 'PUBLISHED',
        );
      }),
    [selectedVersion, tools],
  );

  useEffect(() => {
    if (!selectedTool) return;
    if (
      !selectedVersionId ||
      !selectedTool.versions.some((item) => item.versionId === selectedVersionId)
    ) {
      setSelectedVersionId(selectedTool.versions[0]?.versionId ?? null);
    }
  }, [selectedTool, selectedVersionId]);

  // While the selected version builds: visible tabs only, never overlapping.
  const building = Boolean(selectedVersion && ACTIVE_STATUSES.has(selectedVersion.status));
  const polledTools = useQuery({
    ...toolsQuery(),
    enabled: building,
    staleTime: TOOLS_POLL_MS,
    refetchInterval: building ? TOOLS_POLL_MS : false,
    refetchOnWindowFocus: true,
  });
  useEffect(() => {
    if (polledTools.data) applyList(polledTools.data);
  }, [polledTools.data, applyList]);

  const run = async (name: string, action: () => Promise<unknown>) => {
    setBusy(name);
    setError(null);
    try {
      await action();
      await load(selectedToolId ?? undefined, selectedVersionId ?? undefined);
    } catch (reason) {
      setError(toolErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  };

  const createAndBuild = async () => {
    setBusy('create');
    setError(null);
    let persistedToolId = selectedTool?.toolId ?? null;
    let persistedVersionId = editingVersionId;
    try {
      let tool = selectedTool;
      if (creatingTool) {
        tool = await toolsService.create({
          ...(form.toolId.trim() ? { toolId: form.toolId.trim() } : {}),
          name: form.name.trim(),
          description: form.description.trim(),
          category: form.category,
          publisher: form.publisher.trim(),
        });
        persistedToolId = tool.toolId;
        setSelectedToolId(tool.toolId);
        setCreatingTool(false);
        setCreatingVersion(true);
      }
      if (!tool) throw new Error('Tool is unavailable');
      const definition = definitionFromForm(form, creatingTool);
      if (editingVersionId) {
        const current = tool.versions.find((version) => version.versionId === editingVersionId);
        const updated = await toolsService.updateVersion(tool.toolId, editingVersionId, definition);
        persistedVersionId = updated.version.versionId;
        if (current?.status === 'FAILED') {
          await toolsService.retry(tool.toolId, updated.version.versionId);
        } else {
          await toolsService.build(tool.toolId, updated.version.versionId);
        }
      } else {
        const created = await toolsService.createVersion(tool.toolId, definition);
        persistedVersionId = created.version.versionId;
        setSelectedVersionId(created.version.versionId);
        setCreatingVersion(false);
        await toolsService.build(tool.toolId, created.version.versionId);
      }
      setCreatingTool(false);
      setCreatingVersion(false);
      setEditingVersionId(null);
      setCloneOf(null);
      await load(tool.toolId, persistedVersionId ?? undefined);
    } catch (reason) {
      setError(toolErrorMessage(reason));
      if (persistedToolId) {
        await load(persistedToolId, persistedVersionId ?? undefined).catch(() => undefined);
      }
    } finally {
      setBusy(null);
    }
  };

  const requestSecurityReview = (tool: ManagedTool, version: ManagedToolVersion) => {
    const scanUnsupported = isScanUnavailable(version);
    const counts = version.scanFindings?.severityCounts ?? {};
    const critical = Number(counts.CRITICAL ?? 0);
    const high = Number(counts.HIGH ?? 0);
    setConfirmation({
      title: scanUnsupported ? 'Continue without an automated package scan?' : 'Review findings?',
      description: scanUnsupported
        ? `${scanUnavailableReason(version)} No package finding was checked. Continue only when you trust the publisher and download source.`
        : version.scanFindings?.incomplete
          ? `The scan has more findings than the platform reads. The part it read holds ${critical} Critical and ${high} High package findings, and the unread findings may include more. Review the complete findings in ECR first. Continuing records your review without a complete count and allows this version to be published.`
          : `ECR found ${critical} Critical and ${high} High package findings. Continuing records your review and allows this version to be published.`,
      details: scanUnsupported ? undefined : (
        <FindingsPreview findings={version.scanFindings?.findings ?? []} />
      ),
      actionLabel: scanUnsupported ? 'Continue after review' : 'Accept findings',
      onConfirm: () =>
        void run('accept', async () => {
          try {
            await toolsService.acceptFindings(tool.toolId, version.versionId, {
              imageDigest: version.imageDigest ?? null,
              scanEvaluatedAt: version.scanFindings?.evaluatedAt ?? null,
            });
          } catch (reason) {
            // The scan changed while the dialog was open: show the current
            // one so the administrator reviews it before deciding again.
            if (reason instanceof ApiError && reason.body?.code === 'TOOL_SCAN_CHANGED') {
              await load(tool.toolId, version.versionId).catch(() => undefined);
            }
            throw reason;
          }
        }),
    });
  };

  // Publishing cannot be undone, and the decision rests on the scan stored
  // when the version was checked: say what it found and when.
  const publishScanSummary = (version: ManagedToolVersion) => {
    const scan = version.scanFindings;
    if (!scan) return 'No stored package scan result is available for this version.';
    const accepted = version.securityFindingsAcceptedAt ? ', which an administrator accepted' : '';
    if (isScanUnavailable(version)) {
      return `${scanUnavailableReason(version)} No package finding was checked${version.securityFindingsAcceptedAt ? '; an administrator continued without a scan' : ''}.`;
    }
    const counts = scan.severityCounts ?? {};
    const checkedAt = Date.parse(scan.evaluatedAt ?? '');
    const checkedOn = Number.isNaN(checkedAt) ? '' : ` on ${new Date(checkedAt).toLocaleString()}`;
    return `The package scan${checkedOn} found ${scan.incomplete ? 'at least ' : ''}${Number(counts.CRITICAL ?? 0)} Critical and ${Number(counts.HIGH ?? 0)} High findings${accepted}.`;
  };

  const requestPublish = (tool: ManagedTool, version: ManagedToolVersion) =>
    setConfirmation({
      title: `Publish ${tool.name} ${version.definition.version}?`,
      description: `${publishScanSummary(version)} The scan is not checked again before publishing, and a published version cannot be unpublished.`,
      actionLabel: 'Publish',
      onConfirm: () =>
        void run('publish', () => toolsService.publish(tool.toolId, version.versionId)),
    });

  const requestRebuild = (tool: ManagedTool, version: ManagedToolVersion) =>
    setConfirmation({
      title: `Rebuild ${tool.name} ${version.definition.version}?`,
      description:
        'The version is built and scanned again from the same definition, and the current acceptance is discarded. If the new scan finds Critical or High findings, can only be partly read, or ECR cannot scan the new image, the version waits for review again; otherwise it returns to Ready.',
      actionLabel: 'Rebuild and re-check',
      onConfirm: () => void run('retry', () => toolsService.retry(tool.toolId, version.versionId)),
    });

  const requestRecommendation = (tool: ManagedTool, version: ManagedToolVersion) => {
    const architecture = toolVersionArchitecture(version);
    const current = tool.versions.find(
      (item) => item.versionId === recommendedIdFor(tool, architecture),
    );
    const candidateName =
      version.definition.distribution ?? version.definition.publisher ?? tool.publisher;
    const currentName =
      current?.definition.distribution ?? current?.definition.publisher ?? tool.publisher;
    setConfirmation({
      title: current ? `Replace ${currentName} as recommended?` : `Recommend ${candidateName}?`,
      description: current
        ? `${candidateName} ${version.definition.version} will replace ${currentName} ${current.definition.version} as the ${architecture === 'x86_64' ? 'x86_64 ' : ''}default for ${tool.name}. Existing environments remain unchanged until an administrator creates a new revision.`
        : `${candidateName} ${version.definition.version} will become the ${architecture === 'x86_64' ? 'x86_64 ' : ''}default version offered for ${tool.name}.`,
      actionLabel: current ? 'Replace recommendation' : 'Make recommended',
      onConfirm: () =>
        void run('recommend', () => toolsService.recommend(tool.toolId, version.versionId)),
    });
  };

  return (
    <>
      <SettingsCard
        icon={<Wrench />}
        title="Tool Catalog"
        description="Add a distribution, let the platform build and check it, then publish it for environments."
        headerAction={
          <Button
            size="sm"
            className="gap-1.5"
            disabled={Boolean(busy)}
            onClick={() => {
              setCreatingTool(true);
              setCreatingVersion(false);
              setEditingVersionId(null);
              setCloneOf(null);
              setForm(emptyForm());
              setError(null);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            New tool family
          </Button>
        }
      >
        {loading ? (
          <div className="grid gap-4 lg:grid-cols-[250px_minmax(0,1fr)]">
            <Skeleton className="h-72" />
            <Skeleton className="h-96" />
          </div>
        ) : (
          <div className="grid min-w-0 gap-5 lg:grid-cols-[250px_minmax(0,1fr)]">
            <aside
              aria-label="Tools"
              className="self-start rounded-xl border bg-muted/10 p-2 lg:sticky lg:top-0"
            >
              {showListControls && (
                <div className="space-y-2 p-1">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      aria-label="Search tools"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Search tools"
                      className="h-9 bg-background pl-8 text-xs"
                    />
                  </div>
                  <Select value={filter} onValueChange={(value) => setFilter(value as ToolFilter)}>
                    <SelectTrigger aria-label="Filter tools" className="h-8 bg-background text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All tools</SelectItem>
                      <SelectItem value="attention">Needs attention</SelectItem>
                      <SelectItem value="progress">In progress</SelectItem>
                      <SelectItem value="published">Published</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="mt-1 max-h-[680px] space-y-1 overflow-y-auto">
                {creatingTool && (
                  <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <Plus className="h-3.5 w-3.5 text-primary" />
                      <span className="text-xs font-semibold">New tool</span>
                    </div>
                    <p className="mt-1 text-2xs text-muted-foreground">
                      Unsaved family and first version
                    </p>
                  </div>
                )}
                {filteredTools.map((tool) => {
                  const version = latestToolVersion(tool);
                  const tone = version ? toolStatusTone(version) : 'neutral';
                  const needsAttention = tone === 'warning' || tone === 'danger';
                  return (
                    <button
                      key={tool.toolId}
                      type="button"
                      aria-pressed={!creatingTool && selectedToolId === tool.toolId}
                      className={cn(
                        'w-full rounded-lg border border-transparent px-3 py-2.5 text-left transition-colors hover:bg-muted/60',
                        !creatingTool &&
                          selectedToolId === tool.toolId &&
                          'border-border bg-background shadow-sm',
                      )}
                      onClick={() => {
                        setCreatingTool(false);
                        setCreatingVersion(false);
                        setEditingVersionId(null);
                        setCloneOf(null);
                        setSelectedToolId(tool.toolId);
                      }}
                    >
                      <span className="flex items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="line-clamp-2 break-words text-xs font-semibold">
                            {tool.name}
                          </span>
                          <span className="mt-0.5 block text-2xs text-muted-foreground">
                            {CATEGORY_LABELS[tool.category] ?? tool.category}
                          </span>
                        </span>
                        {version ? (
                          <ToolStatus version={version} />
                        ) : (
                          <Badge
                            variant="outline"
                            size="sm"
                            className="shrink-0 border-transparent bg-muted text-muted-foreground"
                          >
                            No version yet
                          </Badge>
                        )}
                      </span>
                      <span
                        className={cn(
                          'mt-1.5 flex items-center gap-1 text-2xs font-medium text-muted-foreground',
                          needsAttention && TONE_CLASSES[tone].text,
                        )}
                      >
                        {needsAttention && <TriangleAlert className="h-3 w-3 shrink-0" />}
                        {toolSidebarTask(tool, version)}
                      </span>
                    </button>
                  );
                })}
                {filteredTools.length === 0 && (
                  <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                    No tools match this view.
                  </div>
                )}
              </div>
            </aside>

            <div className="min-w-0 space-y-5">
              {creatingTool || creatingVersion ? (
                <ToolVersionForm
                  form={form}
                  tools={tools}
                  creatingTool={creatingTool}
                  editing={Boolean(editingVersionId)}
                  cloneOf={cloneOf}
                  x86_64Available={x86_64Available}
                  disabled={Boolean(busy)}
                  onChange={(value) => {
                    setForm(value);
                    setError(null);
                  }}
                  onCancel={() => {
                    setCreatingTool(false);
                    setCreatingVersion(false);
                    setEditingVersionId(null);
                    setCloneOf(null);
                  }}
                  onSubmit={() => void createAndBuild()}
                />
              ) : selectedTool ? (
                <>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold">{selectedTool.name}</h3>
                        {selectedTool.system && <Badge variant="secondary">Platform</Badge>}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Versions and distributions for this capability.
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-1.5"
                      disabled={Boolean(busy)}
                      onClick={() => {
                        setCreatingVersion(true);
                        setEditingVersionId(null);
                        setCloneOf(null);
                        setForm(emptyForm(selectedTool));
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add distribution or version
                    </Button>
                  </div>

                  {selectedTool.versions.length ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2 border-y py-3">
                        <Select
                          value={selectedVersion?.versionId}
                          onValueChange={setSelectedVersionId}
                        >
                          <SelectTrigger
                            aria-label="Tool version"
                            className="h-9 w-full max-w-sm text-xs"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {selectedTool.versions.map((version) => (
                              <SelectItem key={version.versionId} value={version.versionId}>
                                <span className="flex min-w-0 items-center gap-2">
                                  <span>
                                    {version.definition.distribution ??
                                      version.definition.publisher ??
                                      selectedTool.publisher}{' '}
                                    {version.definition.version}
                                  </span>
                                  {toolVersionArchitecture(version) === 'x86_64' ? (
                                    <Badge variant="secondary" size="sm">
                                      x86_64
                                    </Badge>
                                  ) : null}
                                  <ToolStatus version={version} />
                                </span>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {selectedVersion && isRecommended(selectedTool, selectedVersion) && (
                          <Badge variant="outline" size="sm" className="gap-1">
                            <Star className="h-3 w-3 fill-warning text-warning" />
                            Recommended
                          </Badge>
                        )}
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-8 w-8"
                          title="Refresh"
                          aria-label="Refresh tool status"
                          disabled={Boolean(busy)}
                          onClick={() => void load(selectedTool.toolId)}
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </Button>
                        <div className="ml-auto flex flex-wrap gap-2">
                          {x86_64Available &&
                            selectedVersion &&
                            toolVersionArchitecture(selectedVersion) === 'arm64' &&
                            !selectedTool.versions.some(
                              (item) =>
                                toolVersionArchitecture(item) === 'x86_64' &&
                                item.definition.version === selectedVersion.definition.version,
                            ) && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={Boolean(busy)}
                                onClick={() => {
                                  // Same version, new architecture: keep the
                                  // layout and verification, require a fresh
                                  // x86_64 download and checksum.
                                  setCreatingVersion(true);
                                  setEditingVersionId(null);
                                  setCloneOf(null);
                                  setForm({
                                    ...withArchitecture(
                                      formFromVersion(selectedTool, selectedVersion),
                                      'x86_64',
                                    ),
                                    sourceUrl: '',
                                    publisherChecksum: '',
                                    publisherEvidenceUrl: '',
                                  });
                                }}
                              >
                                <Plus className="h-3.5 w-3.5" />
                                Add x86_64 build
                              </Button>
                            )}
                          {selectedVersion && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={Boolean(busy)}
                              title="Start a new tool family from this version's definition"
                              onClick={() => {
                                setCreatingTool(true);
                                setCreatingVersion(false);
                                setEditingVersionId(null);
                                setError(null);
                                setCloneOf(
                                  `${selectedTool.name} ${selectedVersion.definition.version}`,
                                );
                                setForm(cloneFormFromVersion(selectedTool, selectedVersion));
                              }}
                            >
                              <Copy className="h-3.5 w-3.5" />
                              Clone as new tool
                            </Button>
                          )}
                          {selectedVersion &&
                            ['DRAFT', 'FAILED'].includes(selectedVersion.status) && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={Boolean(busy)}
                                onClick={() => {
                                  setCreatingVersion(true);
                                  setEditingVersionId(selectedVersion.versionId);
                                  setForm(formFromVersion(selectedTool, selectedVersion));
                                }}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                                Edit
                              </Button>
                            )}
                          {selectedVersion?.status === 'DRAFT' && (
                            <Button
                              size="sm"
                              disabled={Boolean(busy) || missingDependencies.length > 0}
                              onClick={() =>
                                void run('build', () =>
                                  toolsService.build(
                                    selectedTool.toolId,
                                    selectedVersion.versionId,
                                  ),
                                )
                              }
                            >
                              <Hammer className="h-3.5 w-3.5" />
                              Build
                            </Button>
                          )}
                          {selectedVersion?.status === 'FAILED' && (
                            <Button
                              size="sm"
                              disabled={Boolean(busy) || missingDependencies.length > 0}
                              onClick={() =>
                                void run('retry', () =>
                                  toolsService.retry(
                                    selectedTool.toolId,
                                    selectedVersion.versionId,
                                  ),
                                )
                              }
                            >
                              <RefreshCw className="h-3.5 w-3.5" />
                              Retry
                            </Button>
                          )}
                          {selectedVersion?.status === 'SECURITY_REVIEW' &&
                            isScanUnavailable(selectedVersion) && (
                              <Button
                                size="sm"
                                disabled={Boolean(busy) || missingDependencies.length > 0}
                                onClick={() =>
                                  void run('retry', () =>
                                    toolsService.retry(
                                      selectedTool.toolId,
                                      selectedVersion.versionId,
                                    ),
                                  )
                                }
                              >
                                <RefreshCw className="h-3.5 w-3.5" />
                                Rebuild
                              </Button>
                            )}
                          {selectedVersion?.status === 'SECURITY_REVIEW' && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={Boolean(busy)}
                              onClick={() => requestSecurityReview(selectedTool, selectedVersion)}
                            >
                              {isScanUnavailable(selectedVersion) ? (
                                <Info className="h-3.5 w-3.5" />
                              ) : (
                                <ShieldQuestion className="h-3.5 w-3.5" />
                              )}
                              {isScanUnavailable(selectedVersion)
                                ? 'Continue without scan'
                                : 'Review package findings'}
                            </Button>
                          )}
                          {selectedVersion?.status === 'READY' && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={Boolean(busy) || missingDependencies.length > 0}
                              onClick={() => requestRebuild(selectedTool, selectedVersion)}
                            >
                              <RefreshCw className="h-3.5 w-3.5" />
                              Rebuild and re-check
                            </Button>
                          )}
                          {selectedVersion?.status === 'READY' && (
                            <Button
                              size="sm"
                              disabled={Boolean(busy)}
                              onClick={() => requestPublish(selectedTool, selectedVersion)}
                            >
                              <Rocket className="h-3.5 w-3.5" />
                              Publish
                            </Button>
                          )}
                          {selectedVersion?.status === 'PUBLISHED' &&
                            !isRecommended(selectedTool, selectedVersion) && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={Boolean(busy)}
                                onClick={() => requestRecommendation(selectedTool, selectedVersion)}
                              >
                                <Star className="h-3.5 w-3.5" />
                                {recommendedIdFor(
                                  selectedTool,
                                  toolVersionArchitecture(selectedVersion),
                                )
                                  ? 'Replace recommendation'
                                  : 'Make recommended'}
                              </Button>
                            )}
                        </div>
                      </div>
                      {missingDependencies.length > 0 &&
                        selectedVersion &&
                        ['DRAFT', 'FAILED', 'READY'].includes(selectedVersion.status) && (
                          <Alert
                            tone="warning"
                            title={`Publish and recommend ${missingDependencies
                              .map(
                                (toolId) =>
                                  tools.find((tool) => tool.toolId === toolId)?.name ?? toolId,
                              )
                              .join(', ')} before building this version.`}
                            action={
                              <div className="flex flex-wrap gap-2">
                                {missingDependencies.map((toolId) => (
                                  <Button
                                    key={toolId}
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      setCreatingVersion(false);
                                      setEditingVersionId(null);
                                      setSelectedToolId(toolId);
                                    }}
                                  >
                                    Open{' '}
                                    {tools.find((tool) => tool.toolId === toolId)?.name ?? toolId}
                                  </Button>
                                ))}
                              </div>
                            }
                          >
                            <AlertDescription className="text-xs">
                              {selectedTool.name} runs on top of{' '}
                              {missingDependencies.length === 1 ? 'this tool' : 'these tools'}, so a
                              recommended published version must exist first.
                            </AlertDescription>
                          </Alert>
                        )}
                      {selectedVersion && (
                        <>
                          <ToolLifecycle
                            version={selectedVersion}
                            recommended={isRecommended(selectedTool, selectedVersion)}
                          />
                          <VersionDetails
                            key={selectedVersion.versionId}
                            tool={selectedTool}
                            version={selectedVersion}
                          />
                        </>
                      )}
                    </>
                  ) : (
                    <div className="border-l-2 border-muted pl-3 text-xs text-muted-foreground">
                      No versions have been added.
                    </div>
                  )}
                </>
              ) : (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <CircleCheck className="h-4 w-4" />
                  Add a tool family to begin.
                </div>
              )}
              {error && (
                <Alert tone="danger" live>
                  <AlertDescription className="whitespace-pre-line text-xs">
                    {error}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          </div>
        )}
      </SettingsCard>

      <AlertDialog
        open={Boolean(confirmation)}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirmation?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          {confirmation?.details}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const action = confirmation?.onConfirm;
                setConfirmation(null);
                action?.();
              }}
            >
              {confirmation?.actionLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
