import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { cn } from '@/lib/utils';
import {
  ecrImageConsoleUrl,
  httpsHref,
  scanFindingsNote,
  scanSeverityLabel,
} from '@/lib/ecrConsole';
import { Disclosure, ProcessOverview } from './environment-builder/ui';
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
  get generic() {
    return uiI18n.t('toolsRegistry.otherCLI');
  },
  java: 'Java JDK',
  go: 'Go SDK',
  rust: 'Rust toolchain',
  maven: 'Apache Maven',
  gradle: 'Gradle',
  dotnet: '.NET SDK',
};
const TOOL_PROCESS_STEPS = [
  {
    get label() {
      return uiI18n.t('toolsRegistry.define');
    },
    get description() {
      return uiI18n.t('toolsRegistry.chooseTheDistributionExactVersionArchitectureAnd');
    },
  },
  {
    get label() {
      return uiI18n.t('toolsRegistry.build');
    },
    get description() {
      return uiI18n.t('toolsRegistry.codebuildCreatesTheReusableToolArtifact');
    },
  },
  {
    get label() {
      return uiI18n.t('toolsRegistry.check');
    },
    get description() {
      return uiI18n.t('toolsRegistry.automaticFunctionalAndPackageChecksRun');
    },
  },
  {
    get label() {
      return uiI18n.t('toolsRegistry.publish');
    },
    get description() {
      return uiI18n.t('toolsRegistry.makeTheVersionAvailableToEnvironments');
    },
  },
  {
    get label() {
      return uiI18n.t('toolsRegistry.recommend');
    },
    get description() {
      return uiI18n.t('toolsRegistry.optionallyMakeItTheDefaultForNew');
    },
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
  if (creatingTool && !form.name.trim())
    issues.push(uiI18n.t('toolsRegistry.giveTheToolFamilyAName'));
  if (!form.version.trim()) {
    issues.push(uiI18n.t('toolsRegistry.enterTheExactVersion'));
  } else if (!VERSION_PATTERN.test(form.version.trim())) {
    issues.push(uiI18n.t('toolsRegistry.theVersionMustStartWithANumber'));
  }
  if (!creatingTool && !form.distribution.trim()) {
    issues.push(uiI18n.t('toolsRegistry.nameTheDistributionForExampleAmazonCorretto'));
  }
  if (!creatingTool && !form.versionPublisher.trim()) {
    issues.push(uiI18n.t('toolsRegistry.nameThePublisherForThisDistribution'));
  }
  if (!form.sourceUrl.trim()) {
    issues.push(
      uiI18n.t('toolsRegistry.addTheValueDownloadURL', {
        value: ARCHITECTURE_LABELS[form.architecture],
      }),
    );
  } else {
    try {
      const source = new URL(form.sourceUrl.trim());
      if (source.protocol !== 'https:')
        issues.push(uiI18n.t('toolsRegistry.theDownloadURLMustUseHTTPS'));
      if (source.username || source.password || source.hash || source.search) {
        issues.push(uiI18n.t('toolsRegistry.useADirectDownloadURLWithoutCredentials'));
      }
    } catch {
      issues.push(uiI18n.t('toolsRegistry.enterAValidDownloadURL'));
    }
  }
  if (
    form.publisherChecksum.trim() &&
    !CHECKSUM_PATTERN[form.publisherChecksumAlgorithm].test(form.publisherChecksum.trim())
  ) {
    issues.push(
      uiI18n.t('toolsRegistry.theOptionalValueChecksumMustContainOnly', {
        value: form.publisherChecksumAlgorithm.toUpperCase(),
      }),
    );
  }
  if (!form.executables.trim())
    issues.push(uiI18n.t('toolsRegistry.advancedOptionsNeedAtLeastOneExecutable'));
  if (!form.versionCommand.trim())
    issues.push(uiI18n.t('toolsRegistry.advancedOptionsNeedAVersionCommand'));
  if (!form.expectedVersion.trim())
    issues.push(uiI18n.t('toolsRegistry.advancedOptionsNeedExpectedVersionOutput'));
  if (form.installerMode === 'script' && !form.installerScript.trim()) {
    issues.push(uiI18n.t('toolsRegistry.addTheCustomInstallerScriptOrUse'));
  }
  return [...new Set(issues)];
};

const issueLabel = (path: string) => {
  if (path === 'version') return uiI18n.t('aidlcReleasesTab.version');
  if (path === 'distribution') return uiI18n.t('toolsRegistry.distribution');
  if (path === 'publisher') return uiI18n.t('toolsRegistry.publisher');
  if (path.startsWith('source.url')) return uiI18n.t('toolsRegistry.downloadURL');
  if (path.startsWith('source.expectedChecksum'))
    return uiI18n.t('toolsRegistry.publisherChecksum');
  if (path.startsWith('installer')) return uiI18n.t('toolsRegistry.archiveInstallation');
  if (path.startsWith('executables')) return uiI18n.t('toolsRegistry.executables');
  if (path.startsWith('dependencies')) return uiI18n.t('graphNodePanel.dependencies');
  if (path.startsWith('aptPackages')) return uiI18n.t('toolsRegistry.requiredPackages');
  if (path.startsWith('environmentVariables'))
    return uiI18n.t('toolsRegistry.environmentVariables');
  if (path.startsWith('verification')) return uiI18n.t('toolsRegistry.verification');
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
      return uiI18n.t('toolsRegistry.checkTheseFieldsValue', {
        value: details.map((item) => `• ${item}`).join('\n'),
      });
  }
  return reason instanceof Error
    ? reason.message
    : uiI18n.t('toolsRegistry.unableToSaveTheToolVersion');
};

const statusClass = (status: string) => {
  if (status === 'FAILED') return 'border-destructive/30 bg-destructive/10 text-destructive';
  if (status === 'PUBLISHED' || status === 'READY')
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  if (status === 'SECURITY_REVIEW')
    return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
  if (ACTIVE_STATUSES.has(status))
    return 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300';
  return 'bg-muted/50 text-muted-foreground';
};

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
    return uiI18n.t('toolsRegistry.ecrNoLongerScansThisImageBecause');
  }
  const reason = (version.scanFindings?.description ?? '')
    .replace(/^\w+Error:\s*/, '')
    .trim()
    .replace(/\.$/, '');
  // Lower-case the first word, but not an acronym such as "OS".
  const [first = '', ...rest] = reason.split(' ');
  const lead = first === first.toUpperCase() ? first : first.toLowerCase();
  return reason
    ? uiI18n.t('toolsRegistry.ecrCouldNotScanThisImageValue', { value: [lead, ...rest].join(' ') })
    : uiI18n.t('toolsRegistry.ecrCouldNotScanThisImage');
};

// What the administrator can do about it, shown with the status.
const scanUnavailableActions = (version: ManagedToolVersion) =>
  scanExpired(version)
    ? uiI18n.t('toolsRegistry.rebuildTheVersionToBuildAndScan')
    : uiI18n.t('toolsRegistry.thisIsAScanLimitationNotA');

const toolStatusLabel = (version: ManagedToolVersion) => {
  if (version.status === 'SECURITY_REVIEW') {
    if (scanExpired(version)) return uiI18n.t('toolsRegistry.scanExpired');
    return isScanUnavailable(version)
      ? uiI18n.t('toolsRegistry.scanUnavailable')
      : uiI18n.t('toolsRegistry.reviewRequired');
  }
  const labels: Record<string, string> = {
    DRAFT: uiI18n.t('status.draft'),
    QUEUED: uiI18n.t('toolsRegistry.queued'),
    BUILDING: uiI18n.t('status.building'),
    SCANNING: uiI18n.t('toolsRegistry.checkingImage'),
    READY: uiI18n.t('toolsRegistry.readyToPublish'),
    PUBLISHED: uiI18n.t('environmentRegistry.published'),
    FAILED: uiI18n.t('status.attention'),
  };
  return labels[version.status] ?? version.status.replaceAll('_', ' ');
};

const latestToolVersion = (tool: ManagedTool) => tool.versions[0] ?? null;

const filterTool = (tool: ManagedTool, filter: ToolFilter) => {
  if (filter === 'all') return true;
  const status = latestToolVersion(tool)?.status;
  if (filter === 'attention') return status === 'SECURITY_REVIEW' || status === 'FAILED';
  if (filter === 'progress') return Boolean(status && ACTIVE_STATUSES.has(status));
  return status === 'PUBLISHED';
};

const toolSidebarTask = (tool: ManagedTool, version: ManagedToolVersion | null) => {
  if (!version) return uiI18n.t('toolsRegistry.addTheFirstVersion');
  if (version.status === 'DRAFT') return uiI18n.t('toolsRegistry.buildAndVerifyThisVersion');
  if (version.status === 'QUEUED') return uiI18n.t('toolsRegistry.waitingForTheBuild');
  if (version.status === 'BUILDING') return uiI18n.t('toolsRegistry.buildingAndVerifyingVersion');
  if (version.status === 'SCANNING') return uiI18n.t('toolsRegistry.scanningToolImagePackages');
  if (version.status === 'SECURITY_REVIEW') {
    if (scanExpired(version)) return uiI18n.t('toolsRegistry.rebuildToScanANewImage');
    return isScanUnavailable(version)
      ? uiI18n.t('toolsRegistry.reviewTheScanLimitation')
      : uiI18n.t('environmentRegistry.reviewSecurityFindings');
  }
  if (version.status === 'READY') return uiI18n.t('toolsRegistry.publishThisVersion');
  if (version.status === 'PUBLISHED') {
    return isRecommended(tool, version)
      ? uiI18n.t('toolsRegistry.recommendedForNewEnvironments')
      : uiI18n.t('toolsRegistry.availableToEnvironments');
  }
  if (version.status === 'FAILED')
    return uiI18n.t('environmentRegistry.correctOrRetryTheFailedBuild');
  return uiI18n.t('toolsRegistry.reviewVersionStatus');
};

function ToolStatus({ version }: { version: ManagedToolVersion }) {
  const scanUnavailable = version.status === 'SECURITY_REVIEW' && isScanUnavailable(version);
  return (
    <Badge
      variant="outline"
      className={cn(
        'text-[10px] font-medium',
        scanUnavailable
          ? 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300'
          : statusClass(version.status),
      )}
    >
      {toolStatusLabel(version)}
    </Badge>
  );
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
  const { t } = useTranslation();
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

  const statusMessage =
    version.status === 'DRAFT'
      ? t('toolsRegistry.theDefinitionIsReadyStartTheBuild')
      : ['QUEUED', 'BUILDING'].includes(version.status)
        ? t('toolsRegistry.codebuildIsDownloadingTheSourceAndCreating')
        : version.status === 'SCANNING'
          ? t('toolsRegistry.theImageWasBuiltECRIsChecking')
          : version.status === 'SECURITY_REVIEW' && scanUnsupported
            ? `${scanUnavailableReason(version)} ${scanUnavailableActions(version)}`
            : version.status === 'SECURITY_REVIEW' && version.scanFindings?.incomplete
              ? t('toolsRegistry.thePartOfTheScanThePlatform', { critical, high })
              : version.status === 'SECURITY_REVIEW'
                ? t('toolsRegistry.ecrFoundCriticalCriticalAndHighHigh', { critical, high })
                : version.status === 'READY'
                  ? t('toolsRegistry.buildAndChecksAreCompletePublishThis')
                  : version.status === 'PUBLISHED' && !recommended
                    ? t('toolsRegistry.publishedVersionsCanBeSelectedExplicitlyMake')
                    : version.status === 'PUBLISHED'
                      ? t('toolsRegistry.thisIsTheRecommendedPublishedVersionFor')
                      : version.failure?.detail ||
                        t('toolsRegistry.theLastAttemptNeedsAttentionBeforeContinuing');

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
                  completed[index] && 'border-emerald-500 bg-emerald-500 text-white',
                  active &&
                    !completed[index] &&
                    'border-primary bg-primary text-primary-foreground',
                )}
              >
                {completed[index] ? (
                  <Check className="h-3.5 w-3.5" />
                ) : active && waiting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Circle className="h-3 w-3" />
                )}
              </span>
              <span
                className={cn(
                  'mt-1.5 block truncate text-[10px] text-muted-foreground',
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
        className={cn(
          'mt-3 flex flex-col gap-3 rounded-lg bg-muted/20 p-2.5 sm:flex-row sm:items-center sm:justify-between',
          version.status === 'FAILED' && 'border-destructive/30 bg-destructive/5',
          version.status === 'SECURITY_REVIEW' &&
            !scanUnsupported &&
            'border-amber-500/30 bg-amber-500/5',
          version.status === 'SECURITY_REVIEW' &&
            scanUnsupported &&
            'border-blue-500/30 bg-blue-500/5',
        )}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          {waiting ? (
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-primary" />
          ) : version.status === 'SECURITY_REVIEW' ? (
            scanUnsupported ? (
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
            ) : (
              <ShieldQuestion className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            )
          ) : version.status === 'FAILED' ? (
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
          )}
          <div>
            <p className="text-xs font-semibold">{toolStatusLabel(version)}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
              {statusMessage}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {version.buildLogUrl && (
            <Button size="sm" variant="outline" asChild>
              <a href={version.buildLogUrl} target="_blank" rel="noreferrer">
                {t('toolsRegistry.codebuildLogs')} <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </Button>
          )}
          {ecrUrl && version.imageDigest && (
            <Button size="sm" variant="outline" asChild>
              <a href={ecrUrl} target="_blank" rel="noreferrer">
                {t('toolsRegistry.openECR')} <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

const SOURCE_TRUST_LABELS = {
  get PLATFORM_PINNED() {
    return uiI18n.t('toolsRegistry.platformPinned');
  },
  get PUBLISHER_VERIFIED() {
    return uiI18n.t('toolsRegistry.publisherVerified');
  },
} as const;

function VersionEvidence({ version }: { version: ManagedToolVersion }) {
  const { t } = useTranslation();
  const findings = version.scanFindings?.findings ?? [];
  const incomplete = version.scanFindings?.incomplete === true;
  const findingsNote = scanFindingsNote(
    version.scanFindings,
    Boolean(version.securityFindingsAcceptedAt),
  );
  const imageFindingsUrl = ecrImageConsoleUrl(version.imageUri, version.imageDigest);
  const labelSpace = uiI18n.resolvedLanguage === 'ja' ? '' : ' ';
  const scanUnsupported = isScanUnavailable(version);
  const scanLimitationAccepted =
    scanUnsupported &&
    (version.verification?.securityScan === 'ACCEPTED' ||
      Boolean(version.securityFindingsAcceptedAt));
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl border p-3">
          <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t('toolsRegistry.source')}
          </p>
          <p className="mt-2 text-xs font-medium">
            {version.source
              ? SOURCE_TRUST_LABELS[version.source.trustLevel]
              : t('toolsRegistry.waitingForBuild')}
          </p>
          {version.source && (
            <>
              <p className="mt-1 text-[10px] text-muted-foreground">
                {t('toolsRegistry.downloadComplete')}
              </p>
              <a
                href={version.source.requestedUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-1 inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
              >
                {t('toolsRegistry.viewDownload')} <ExternalLink className="h-3 w-3" />
              </a>
            </>
          )}
        </div>
        <div className="rounded-xl border p-3">
          <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t('toolsRegistry.artifact')}
          </p>
          <p className="mt-2 text-xs font-medium">
            {version.imageDigest
              ? t('toolsRegistry.imageCreated')
              : t('toolsRegistry.waitingForBuild')}
          </p>
          {version.imageSizeBytes ? (
            <p className="mt-1 font-mono text-[10px] text-muted-foreground">
              {(version.imageSizeBytes / 1024 / 1024).toFixed(1)} MiB
            </p>
          ) : null}
        </div>
        <div className="rounded-xl border p-3">
          <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t('toolsRegistry.functionalCheck')}
          </p>
          <p className="mt-2 text-xs font-medium">
            {version.verification ? t('status.passed') : t('toolsRegistry.waitingForChecks')}
          </p>
          {scanUnsupported && scanLimitationAccepted && (
            <p className="mt-1 text-[10px] text-muted-foreground">
              {t('toolsRegistry.automatedPackageScanWasUnavailableAndReviewed')}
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
              {t('toolsRegistry.viewAllFindingsInECR')} <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      )}
      {findings.length > 0 && (
        <div className="divide-y overflow-hidden rounded border">
          {findings.map((finding, index) => (
            <div
              key={`${finding.id}-${index}`}
              className="grid gap-2 px-3 py-2 text-[11px] sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]"
            >
              <Badge variant="outline" className="w-fit font-mono text-[10px]">
                {scanSeverityLabel(finding.severity, true)}
              </Badge>
              <span className="truncate font-mono">{finding.id}</span>
              {httpsHref(finding.uri) ? (
                <a
                  href={httpsHref(finding.uri) ?? undefined}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-primary hover:underline"
                >
                  {finding.packageName ?? t('toolsRegistry.unknownPackage')}
                  {finding.packageVersion ? ` ${finding.packageVersion}` : ''}
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : (
                <span className="font-mono text-muted-foreground">
                  {finding.packageName ?? t('toolsRegistry.unknownPackage')}
                  {finding.packageVersion ? ` ${finding.packageVersion}` : ''}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {version.securityFindingsAcceptedAt && (
        <p className="text-[11px] text-muted-foreground">
          {scanUnsupported
            ? t('toolsRegistry.automatedScanLimitation')
            : t('toolsRegistry.packageFindings')}{' '}
          {t('toolsRegistry.reviewedBy')}
          {labelSpace}
          {version.securityFindingsAcceptedBy ?? uiI18n.t('toolsRegistry.administrator')}{' '}
          {t('toolsRegistry.on')}
          {labelSpace}
          {new Date(version.securityFindingsAcceptedAt).toLocaleString()}.
        </p>
      )}
      {(version.source || version.imageDigest || version.scanFindings) && (
        <Disclosure
          title={t('toolsRegistry.technicalDetails')}
          contentClassName="space-y-2 font-mono text-[10px] text-muted-foreground"
        >
          {version.source && (
            <p className="break-all">
              {t('toolsRegistry.sourceSHA256')}
              {labelSpace}
              {version.source.sha256}
            </p>
          )}
          {version.imageDigest && (
            <p className="break-all">
              {t('toolsRegistry.image')}
              {labelSpace}
              {version.imageDigest}
            </p>
          )}
          {version.scanFindings?.status && (
            <p>
              {t('toolsRegistry.scanStatus')}
              {labelSpace}
              {version.scanFindings.status}
            </p>
          )}
          {typeof version.verification?.runtimeCompatibilityVersion === 'string' && (
            <p>
              {t('toolsRegistry.runtimeContract')}
              {labelSpace}
              {String(version.verification.runtimeCompatibilityVersion)}
            </p>
          )}
        </Disclosure>
      )}
      {version.failure && (
        <div className="border-l-2 border-destructive/60 pl-3 text-xs text-destructive">
          <div className="font-medium">
            {version.failure.reason ?? t('toolsRegistry.buildFailed')}
          </div>
          {version.failure.detail && <div className="mt-1">{version.failure.detail}</div>}
        </div>
      )}
    </div>
  );
}

function VersionDetails({ tool, version }: { tool: ManagedTool; version: ManagedToolVersion }) {
  const { t } = useTranslation();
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
            aria-label={t('toolsRegistry.detailsAndEvidence')}
            className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
          >
            <span>
              <span className="block text-xs font-semibold">
                {t('toolsRegistry.detailsAndEvidence')}
              </span>
              <span className="mt-0.5 block text-[10px] text-muted-foreground">
                {t('toolsRegistry.sourceImageChecksAndTechnicalMetadata')}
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
                <p className="text-muted-foreground">{t('toolsRegistry.distribution')}</p>
                <p className="mt-1 font-medium">
                  {version.definition.distribution ??
                    version.definition.publisher ??
                    tool.publisher}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground">{t('toolsRegistry.publisher')}</p>
                <p className="mt-1 font-medium">{version.definition.publisher ?? tool.publisher}</p>
              </div>
              <div>
                <p className="text-muted-foreground">{t('aidlcReleasesTab.version')}</p>
                <p className="mt-1 font-mono">{version.definition.version}</p>
              </div>
              <div>
                <p className="text-muted-foreground">{t('toolsRegistry.toolType')}</p>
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
  const { t } = useTranslation();
  // A clone opens the advanced options so the copied definition can be read.
  const [advancedOpen, setAdvancedOpen] = useState(editing || Boolean(cloneOf));
  const issues = validateToolForm(form, creatingTool);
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
              ? t('toolsRegistry.newToolFamilyFromCloneOf', { cloneOf })
              : t('toolsRegistry.newToolFamily')
            : editing
              ? t('toolsRegistry.editNameVersion', { name: form.name, version: form.version })
              : t('toolsRegistry.addANameDistributionOrVersion', { name: form.name })}
        </h3>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>

      <ProcessOverview steps={[...TOOL_PROCESS_STEPS]} />

      {!creatingTool && !editing && (
        <div className="flex items-start gap-2 rounded-lg border border-blue-500/25 bg-blue-500/5 p-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t('toolsRegistry.alternativesThatProvideTheSameCapabilityBelong')}{' '}
            {PRESET_LABELS[form.preset]} {t('toolsRegistry.settingsAreAppliedAutomatically')}
          </p>
        </div>
      )}

      {creatingTool && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="tool-name" className="text-xs">
                {t('composer.name')}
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
                {t('toolsRegistry.publisher')}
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
            title={t('toolsRegistry.familyDetailsOptional')}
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
                placeholder={t('toolsRegistry.generatedFromTheName')}
                disabled={disabled}
                className="font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tool-category" className="text-xs">
                {t('toolsRegistry.category')}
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
                  <SelectItem value="language-sdk">{t('toolsRegistry.languageSDK')}</SelectItem>
                  <SelectItem value="build-tool">{t('toolsRegistry.buildTool')}</SelectItem>
                  <SelectItem value="cli">CLI</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="tool-description" className="text-xs">
                {t('common.description')}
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
                {t('toolsRegistry.distribution')}
              </Label>
              <Input
                id="tool-distribution"
                value={form.distribution}
                onChange={(event) => onChange({ ...form, distribution: event.target.value })}
                placeholder="Amazon Corretto"
                disabled={disabled}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tool-version-publisher" className="text-xs">
                {t('toolsRegistry.publisher')}
              </Label>
              <Input
                id="tool-version-publisher"
                value={form.versionPublisher}
                onChange={(event) => onChange({ ...form, versionPublisher: event.target.value })}
                placeholder="Amazon Web Services"
                disabled={disabled}
              />
            </div>
          </>
        )}
        {(creatingTool || editing) && (
          <div className="space-y-1.5">
            <Label htmlFor="tool-preset" className="text-xs">
              {t('toolsRegistry.toolType')}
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
            {t('toolsRegistry.exactVersion')}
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
            placeholder="21.0.8.9.1"
            disabled={disabled || editing}
            className="font-mono"
          />
        </div>
        {(x86_64Available || form.architecture === 'x86_64') && (
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="tool-architecture" className="text-xs">
              {t('toolsRegistry.architecture')}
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
                <SelectItem value="arm64">
                  {t('toolsRegistry.arm64MicroVMsAndArm64Instances')}
                </SelectItem>
                <SelectItem value="x86_64">{t('toolsRegistry.x8664X8664Instances')}</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground">
              {t('toolsRegistry.eachArchitectureIsASeparateVersionWith')}
            </p>
          </div>
        )}
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="tool-source" className="text-xs">
            {ARCHITECTURE_LABELS[form.architecture]} {t('toolsRegistry.downloadURL2')}
          </Label>
          <Input
            id="tool-source"
            type="url"
            value={form.sourceUrl}
            onChange={(event) => onChange({ ...form, sourceUrl: event.target.value })}
            placeholder={
              form.architecture === 'x86_64'
                ? 'https://publisher.example/tool-linux-x64.tar.gz'
                : 'https://publisher.example/tool-linux-arm64.tar.gz'
            }
            disabled={disabled}
            className="font-mono text-xs"
          />
          <p className="text-[11px] text-muted-foreground">
            {t('toolsRegistry.useThePublisherSDirectTarGz')}
          </p>
        </div>
      </div>

      <div className="flex items-start gap-2 rounded-lg border bg-muted/15 p-3">
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {t('toolsRegistry.forStandardJavaGoRustMavenGradle')}
        </p>
      </div>

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <section className="rounded-xl border">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
            >
              <span>
                <span className="block text-xs font-semibold">
                  {t('toolsRegistry.advancedOptions')}
                </span>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">
                  {t('toolsRegistry.onlyForNonStandardArchivesOrCustom')}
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
                title={t('toolsRegistry.publisherIntegrityDetailsOptional')}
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
                  <SelectTrigger aria-label={t('toolsRegistry.checksumAlgorithm')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sha256">SHA-256</SelectItem>
                    <SelectItem value="sha512">SHA-512</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  aria-label={t('toolsRegistry.publisherChecksum')}
                  value={form.publisherChecksum}
                  onChange={(event) => onChange({ ...form, publisherChecksum: event.target.value })}
                  placeholder={t('toolsRegistry.optionalPublishedDigest')}
                  disabled={disabled}
                  className="font-mono text-xs"
                />
                <Input
                  aria-label={t('toolsRegistry.checksumEvidenceURL')}
                  value={form.publisherEvidenceUrl}
                  onChange={(event) =>
                    onChange({ ...form, publisherEvidenceUrl: event.target.value })
                  }
                  placeholder="https://publisher.example/checksums.txt"
                  disabled={disabled}
                  className="font-mono text-xs sm:col-span-2"
                />
                <p className="text-[11px] text-muted-foreground sm:col-span-2">
                  {t('toolsRegistry.whenBothValuesAreSuppliedAndIndependently')}
                </p>
              </Disclosure>

              <div className="space-y-3 rounded border p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-medium">
                      {t('toolsRegistry.generatedArchiveInstallation')}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      {t('toolsRegistry.extractTheVerifiedArchiveWithoutExecutingPublisher')}
                    </p>
                  </div>
                  <Switch
                    aria-label={t('toolsRegistry.useCustomInstaller')}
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
                      {t('toolsRegistry.rootFoldersToRemove')}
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
                      {t('toolsRegistry.sandboxedBashInstaller')}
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
                    <p className="text-[11px] text-muted-foreground">
                      {t('toolsRegistry.runsWithoutAWSCredentialsMetadataAccessHost')}
                    </p>
                  </div>
                )}
              </div>

              <Disclosure
                title={t('toolsRegistry.executablesDependenciesAndCustomVerification')}
                defaultOpen={Boolean(cloneOf)}
                contentClassName="grid gap-4 lg:grid-cols-2"
              >
                <div className="space-y-1.5">
                  <Label htmlFor="tool-executables" className="text-xs">
                    {t('toolsRegistry.exposedExecutables')}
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
                  <Label className="text-xs">{t('toolsRegistry.toolDependencies')}</Label>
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
                    <p className="text-[11px] text-muted-foreground">
                      {t('toolsRegistry.noCatalogDependencies')}
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tool-apt" className="text-xs">
                    {t('toolsRegistry.requiredAptPackages')}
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
                    {t('toolsRegistry.environmentVariables')}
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
                    {t('toolsRegistry.versionCommand')}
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
                    {t('toolsRegistry.expectedOutput')}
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
                    {t('toolsRegistry.additionalNetworklessVerification')}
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
                    <Label className="text-xs">{t('toolsRegistry.verificationFixtureFiles')}</Label>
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
                      {t('toolsRegistry.addFile')}
                    </Button>
                  </div>
                  {form.verificationFiles.length ? (
                    <div className="divide-y rounded border">
                      {form.verificationFiles.map((file, index) => (
                        <div key={index} className="space-y-2 p-3">
                          <div className="flex items-center gap-2">
                            <Input
                              aria-label={t('toolsRegistry.verificationFileValuePath', {
                                value: index + 1,
                              })}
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
                              title={t('toolsRegistry.removeFixture')}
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
                            aria-label={t('toolsRegistry.verificationFileValueContent', {
                              value: index + 1,
                            })}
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
                    <p className="text-[11px] text-muted-foreground">
                      {t('toolsRegistry.optionalTextFilesMountedReadOnlyFor')}
                    </p>
                  )}
                </div>
              </Disclosure>
            </div>
          </CollapsibleContent>
        </section>
      </Collapsible>

      {issues.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
          <p className="text-xs font-medium text-amber-800 dark:text-amber-200">
            {t('toolsRegistry.beforeStartingTheBuild')}
          </p>
          <ul className="mt-1.5 space-y-1 text-[11px] text-amber-800/90 dark:text-amber-200/90">
            {issues.map((issue) => (
              <li key={issue} className="flex items-start gap-1.5">
                <span aria-hidden="true">•</span>
                <span>{issue}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <Button
        size="sm"
        className="gap-1.5"
        disabled={disabled || issues.length > 0}
        onClick={onSubmit}
      >
        {disabled ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Hammer />}
        {editing ? t('toolsRegistry.saveAndRebuild') : t('toolsRegistry.createAndStartBuild')}
      </Button>
    </div>
  );
}

export function ToolsRegistry() {
  const { t } = useTranslation();
  const [tools, setTools] = useState<ManagedTool[]>([]);
  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [creatingTool, setCreatingTool] = useState(false);
  const [creatingVersion, setCreatingVersion] = useState(false);
  const [editingVersionId, setEditingVersionId] = useState<string | null>(null);
  const [cloneOf, setCloneOf] = useState<string | null>(null);
  const [form, setForm] = useState<ToolForm>(emptyForm());
  const [loading, setLoading] = useState(true);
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

  const load = useCallback(async (preferredToolId?: string, preferredVersionId?: string) => {
    const values = await toolsService.list();
    setTools(values);
    setSelectedToolId((current) => {
      const candidate = preferredToolId ?? current;
      return candidate && values.some((tool) => tool.toolId === candidate)
        ? candidate
        : (values[0]?.toolId ?? null);
    });
    if (preferredVersionId) setSelectedVersionId(preferredVersionId);
    return values;
  }, []);

  useEffect(() => {
    void load()
      .catch((reason) =>
        setError(
          reason instanceof Error ? reason.message : uiI18n.t('toolsRegistry.failedToLoadTools'),
        ),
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
  const filteredTools = useMemo(() => {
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
  }, [filter, search, tools]);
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

  useEffect(() => {
    if (!selectedVersion || !ACTIVE_STATUSES.has(selectedVersion.status)) return;
    const timer = window.setInterval(() => void load(selectedToolId ?? undefined), 8000);
    return () => window.clearInterval(timer);
  }, [load, selectedToolId, selectedVersion]);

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
      if (!tool) throw new Error(t('toolsRegistry.toolIsUnavailable'));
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
      title: scanUnsupported
        ? t('toolsRegistry.continueWithoutAnAutomatedPackageScan')
        : t('toolsRegistry.reviewFindings'),
      description: scanUnsupported
        ? uiI18n.t('toolsRegistry.valueNoPackageFindingWasCheckedContinue', {
            value: scanUnavailableReason(version),
          })
        : version.scanFindings?.incomplete
          ? t('toolsRegistry.theScanHasMoreFindingsThanThe', { critical, high })
          : t('toolsRegistry.ecrFoundCriticalCriticalAndHighHigh2', { critical, high }),
      actionLabel: scanUnsupported
        ? t('toolsRegistry.continueAfterReview')
        : t('toolsRegistry.acceptFindings'),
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
    if (!scan) return t('toolsRegistry.noStoredPackageScanResultIsAvailable');
    const accepted = version.securityFindingsAcceptedAt
      ? uiI18n.t('toolsRegistry.whichAnAdministratorAccepted')
      : '';
    if (isScanUnavailable(version)) {
      return uiI18n.t('toolsRegistry.valueNoPackageFindingWasCheckedValueNext', {
        value: scanUnavailableReason(version),
        valueNext: version.securityFindingsAcceptedAt
          ? uiI18n.t('toolsRegistry.anAdministratorContinuedWithoutAScan')
          : '',
      });
    }
    const counts = scan.severityCounts ?? {};
    const checkedAt = Date.parse(scan.evaluatedAt ?? '');
    const checkedOn = Number.isNaN(checkedAt)
      ? ''
      : uiI18n.t('toolsRegistry.onValue', { value: new Date(checkedAt).toLocaleString() });
    return uiI18n.t('toolsRegistry.thePackageScanCheckedOnFoundValueValueNext', {
      checkedOn,
      value: scan.incomplete ? uiI18n.t('toolsRegistry.atLeast') : '',
      valueNext: Number(counts.CRITICAL ?? 0),
      valueNextNext: Number(counts.HIGH ?? 0),
      accepted,
    });
  };

  const requestPublish = (tool: ManagedTool, version: ManagedToolVersion) =>
    setConfirmation({
      title: t('toolsRegistry.publishNameVersion', {
        name: tool.name,
        version: version.definition.version,
      }),
      description: uiI18n.t('toolsRegistry.valueTheScanIsNotCheckedAgain', {
        value: publishScanSummary(version),
      }),
      actionLabel: t('toolsRegistry.publish'),
      onConfirm: () =>
        void run('publish', () => toolsService.publish(tool.toolId, version.versionId)),
    });

  const requestRebuild = (tool: ManagedTool, version: ManagedToolVersion) =>
    setConfirmation({
      title: t('toolsRegistry.rebuildNameVersion', {
        name: tool.name,
        version: version.definition.version,
      }),
      description: t('toolsRegistry.theVersionIsBuiltAndScannedAgain'),
      actionLabel: t('toolsRegistry.rebuildAndReCheck'),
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
      title: current
        ? t('toolsRegistry.replaceCurrentNameAsRecommended', { currentName })
        : t('toolsRegistry.recommendCandidateName', { candidateName }),
      description: current
        ? uiI18n.t('toolsRegistry.candidatenameVersionWillReplaceCurrentNameVersionNextAs', {
            candidateName,
            version: version.definition.version,
            currentName,
            versionNext: current.definition.version,
            value: architecture === 'x86_64' ? 'x86_64 ' : '',
            name: tool.name,
          })
        : uiI18n.t('toolsRegistry.candidatenameVersionWillBecomeTheValueDefault', {
            candidateName,
            version: version.definition.version,
            value: architecture === 'x86_64' ? 'x86_64 ' : '',
            name: tool.name,
          }),
      actionLabel: current
        ? t('toolsRegistry.replaceRecommendation')
        : t('toolsRegistry.makeRecommended'),
      onConfirm: () =>
        void run('recommend', () => toolsService.recommend(tool.toolId, version.versionId)),
    });
  };

  return (
    <>
      <SettingsCard
        icon={<Wrench />}
        title={t('toolsRegistry.toolCatalog')}
        description={t('toolsRegistry.addADistributionLetThePlatformBuild')}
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
            {t('toolsRegistry.newToolFamily')}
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
            <aside className="self-start rounded-xl border bg-muted/10 p-2 lg:sticky lg:top-0">
              <div className="space-y-2 p-1">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    aria-label={t('toolsRegistry.searchTools')}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder={t('toolsRegistry.searchTools')}
                    className="h-9 bg-background pl-8 text-xs"
                  />
                </div>
                <Select value={filter} onValueChange={(value) => setFilter(value as ToolFilter)}>
                  <SelectTrigger
                    aria-label={t('toolsRegistry.filterTools')}
                    className="h-8 bg-background text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('toolsRegistry.allTools')}</SelectItem>
                    <SelectItem value="attention">{t('status.attention')}</SelectItem>
                    <SelectItem value="progress">{t('environmentRegistry.inProgress')}</SelectItem>
                    <SelectItem value="published">{t('environmentRegistry.published')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="mt-1 max-h-[680px] space-y-1 overflow-y-auto">
                {creatingTool && (
                  <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <Plus className="h-3.5 w-3.5 text-primary" />
                      <span className="text-xs font-semibold">{t('toolsRegistry.newTool')}</span>
                    </div>
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      {t('toolsRegistry.unsavedFamilyAndFirstVersion')}
                    </p>
                  </div>
                )}
                {filteredTools.map((tool) => {
                  const version = latestToolVersion(tool);
                  const needsAttention =
                    version?.status === 'SECURITY_REVIEW' || version?.status === 'FAILED';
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
                          <span className="block truncate text-xs font-semibold">{tool.name}</span>
                          <span className="mt-0.5 block truncate text-[10px] text-muted-foreground">
                            <span className="font-mono">{tool.toolId}</span> ·{' '}
                            {tool.category.replaceAll('-', ' ')}
                          </span>
                        </span>
                        {version ? (
                          <ToolStatus version={version} />
                        ) : (
                          <Badge
                            variant="outline"
                            className="shrink-0 bg-muted/50 px-1.5 py-0 text-[10px] text-muted-foreground"
                          >
                            {t('toolsRegistry.notCreated')}
                          </Badge>
                        )}
                      </span>
                      <span
                        className={cn(
                          'mt-1.5 block text-[10px] font-medium text-muted-foreground',
                          needsAttention && 'text-amber-700 dark:text-amber-300',
                        )}
                      >
                        {toolSidebarTask(tool, version)}
                      </span>
                    </button>
                  );
                })}
                {filteredTools.length === 0 && (
                  <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                    {t('toolsRegistry.noToolsMatchThisView')}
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
                        {selectedTool.system && (
                          <Badge variant="secondary">{t('toolsRegistry.platform')}</Badge>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t('toolsRegistry.versionsAndDistributionsForThisCapability')}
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
                      {t('toolsRegistry.addDistributionOrVersion')}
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
                            aria-label={t('toolsRegistry.toolVersion')}
                            className="h-8 w-72 font-mono text-xs"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {selectedTool.versions.map((version) => (
                              <SelectItem key={version.versionId} value={version.versionId}>
                                {version.definition.distribution ??
                                  version.definition.publisher ??
                                  selectedTool.publisher}{' '}
                                {version.definition.version}
                                {toolVersionArchitecture(version) === 'x86_64'
                                  ? ' · x86_64'
                                  : ''} ·{' '}
                                {toolStatusLabel(version)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {selectedVersion && <ToolStatus version={selectedVersion} />}
                        {selectedVersion &&
                          toolVersionArchitecture(selectedVersion) === 'x86_64' && (
                            <Badge variant="secondary" className="text-[10px]">
                              x86_64
                            </Badge>
                          )}
                        {selectedVersion && isRecommended(selectedTool, selectedVersion) && (
                          <Badge variant="outline" className="gap-1 text-[10px]">
                            <Star className="h-3 w-3 fill-amber-400 text-amber-500" />
                            {t('toolsRegistry.recommended')}
                          </Badge>
                        )}
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-8 w-8"
                          title={t('common.refresh')}
                          aria-label={t('toolsRegistry.refreshToolStatus')}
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
                                {t('toolsRegistry.addX8664Build')}
                              </Button>
                            )}
                          {selectedVersion && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={Boolean(busy)}
                              title={t('toolsRegistry.startANewToolFamilyFromThis')}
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
                              {t('toolsRegistry.cloneAsNewTool')}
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
                                {t('toolsRegistry.edit')}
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
                              {t('toolsRegistry.build')}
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
                              {t('common.retry')}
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
                                {t('toolsRegistry.rebuild')}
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
                                ? t('toolsRegistry.continueWithoutScan')
                                : t('toolsRegistry.reviewPackageFindings')}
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
                              {t('toolsRegistry.rebuildAndReCheck')}
                            </Button>
                          )}
                          {selectedVersion?.status === 'READY' && (
                            <Button
                              size="sm"
                              disabled={Boolean(busy)}
                              onClick={() => requestPublish(selectedTool, selectedVersion)}
                            >
                              <Rocket className="h-3.5 w-3.5" />
                              {t('toolsRegistry.publish')}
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
                                  ? t('toolsRegistry.replaceRecommendation')
                                  : t('toolsRegistry.makeRecommended')}
                              </Button>
                            )}
                        </div>
                      </div>
                      {missingDependencies.length > 0 &&
                        selectedVersion &&
                        ['DRAFT', 'FAILED', 'READY'].includes(selectedVersion.status) && (
                          <div className="border-l-2 border-amber-500/60 pl-3 text-xs text-amber-700 dark:text-amber-300">
                            {t('toolsRegistry.publishAndRecommend')}{' '}
                            {missingDependencies
                              .map(
                                (toolId) =>
                                  tools.find((tool) => tool.toolId === toolId)?.name ?? toolId,
                              )
                              .join(', ')}{' '}
                            {t('toolsRegistry.beforeBuildingThisVersion')}
                          </div>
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
                      {t('toolsRegistry.noVersionsHaveBeenAdded')}
                    </div>
                  )}
                </>
              ) : (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <CircleCheck className="h-4 w-4" />
                  {t('toolsRegistry.addAToolFamilyToBegin')}
                </div>
              )}
              {error && (
                <div className="whitespace-pre-line rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
                  {error}
                </div>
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
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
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
