// A tool family's release feed: where its publisher lists releases and how a
// release tag becomes a version, download and checksum. The platform reads it
// on a schedule and drafts and builds the newest release on each line of
// the published versions (never a new major). Shown only when the deployment enables
// release feeds.

import { useState, type ReactNode } from 'react';
import { Loader2, Pencil, Radar, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { ApiError } from '@/services/api';
import {
  toolsService,
  type ManagedTool,
  type ToolReleaseCheck,
  type ToolReleaseFeed,
  type ToolReleaseFeedType,
} from '@/services/environments';

const SOURCE_TYPES: { value: ToolReleaseFeedType; label: string; help: string }[] = [
  {
    value: 'github-tags',
    label: 'GitHub tags',
    help: 'Every tag of a GitHub repository. Write the tag pattern so it skips pre-release tags.',
  },
  {
    value: 'gitlab-releases',
    label: 'GitLab releases',
    help: 'The releases of a GitLab project, excluding upcoming releases.',
  },
  {
    value: 'json',
    label: 'JSON list',
    help: 'A JSON document holding a list of versions, or of objects with a version field.',
  },
  {
    value: 'html-index',
    label: 'Download page',
    help: 'An HTML page or directory listing; each link’s last path segment is read as a tag.',
  },
];

const RESULT_LABELS: Record<ToolReleaseCheck['results'][number]['status'], string> = {
  UP_TO_DATE: 'up to date',
  NEW_RELEASE: 'new release',
  DRAFTED: 'drafted',
  DRAFT_FAILED: 'could not draft',
  FEED_FAILED: 'feed could not be read',
  CURRENT_NOT_IN_FEED: 'no published version found in the feed',
};

const emptyFeed = (): ToolReleaseFeed => ({
  enabled: true,
  source: { type: 'github-tags', repository: '' },
  tagPattern: String.raw`^v(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$`,
  track: 'patch',
  versionTemplate: '{major}.{minor}.{patch}',
  urlTemplate: '',
  checksum: { algorithm: 'sha256', urlTemplate: '{url}.sha256' },
  architectures: {},
  autoPublish: false,
  autoRecommend: false,
});

const feedError = (reason: unknown) => {
  if (reason instanceof ApiError && Array.isArray(reason.body?.issues)) {
    const details = (reason.body.issues as { path?: unknown; message?: unknown }[])
      .filter((entry) => typeof entry?.path === 'string' && typeof entry?.message === 'string')
      .map((entry) => `${String(entry.path)}: ${String(entry.message)}`);
    if (details.length)
      return `Check these fields:\n${details.map((item) => `• ${item}`).join('\n')}`;
  }
  return reason instanceof Error ? reason.message : 'Unable to save the release feed';
};

function Field({
  id,
  label,
  help,
  children,
}: {
  id: string;
  label: string;
  help?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      {children}
      {help && <p className="text-[10px] text-muted-foreground">{help}</p>}
    </div>
  );
}

function FeedForm({
  draft,
  onChange,
}: {
  draft: ToolReleaseFeed;
  onChange: (feed: ToolReleaseFeed) => void;
}) {
  const set = (patch: Partial<ToolReleaseFeed>) => onChange({ ...draft, ...patch });
  const setSource = (patch: Partial<ToolReleaseFeed['source']>) =>
    set({ source: { ...draft.source, ...patch } });
  const type = draft.source.type;
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field
          id="release-source-type"
          label="Feed"
          help={SOURCE_TYPES.find((item) => item.value === type)?.help}
        >
          <Select
            value={type}
            onValueChange={(value) =>
              setSource({ type: value as ToolReleaseFeedType, repository: '', url: '' })
            }
          >
            <SelectTrigger id="release-source-type" className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SOURCE_TYPES.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {(type === 'github-tags' || type === 'gitlab-releases') && (
          <Field id="release-repository" label="Repository">
            <Input
              id="release-repository"
              value={draft.source.repository ?? ''}
              onChange={(event) => setSource({ repository: event.target.value })}
              placeholder="owner/name"
              className="h-8 font-mono text-xs"
            />
          </Field>
        )}
        {type !== 'github-tags' && (
          <Field
            id="release-source-url"
            label={type === 'gitlab-releases' ? 'GitLab URL (optional)' : 'Feed URL'}
          >
            <Input
              id="release-source-url"
              value={draft.source.url ?? ''}
              onChange={(event) => setSource({ url: event.target.value })}
              placeholder={
                type === 'gitlab-releases' ? 'https://gitlab.com' : 'https://example.com/releases'
              }
              className="h-8 font-mono text-xs"
            />
          </Field>
        )}
        {type === 'json' && (
          <>
            <Field
              id="release-source-path"
              label="List path"
              help="Empty when the document is the list."
            >
              <Input
                id="release-source-path"
                value={draft.source.path ?? ''}
                onChange={(event) => setSource({ path: event.target.value })}
                placeholder="data.releases"
                className="h-8 font-mono text-xs"
              />
            </Field>
            <Field
              id="release-source-field"
              label="Version field"
              help="Empty when the list holds strings."
            >
              <Input
                id="release-source-field"
                value={draft.source.field ?? ''}
                onChange={(event) => setSource({ field: event.target.value })}
                placeholder="version"
                className="h-8 font-mono text-xs"
              />
            </Field>
          </>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <Field
            id="release-tag-pattern"
            label="Tag pattern"
            help="A regular expression with named groups major, minor, patch and build. Versions compare on these numbers; a missing group counts as 0."
          >
            <Input
              id="release-tag-pattern"
              value={draft.tagPattern}
              onChange={(event) => set({ tagPattern: event.target.value })}
              className="h-8 font-mono text-xs"
            />
          </Field>
        </div>
        <Field
          id="release-track"
          label="Track"
          help={
            draft.track === 'patch'
              ? 'Same major and minor as each published version.'
              : 'Same major as each published version.'
          }
        >
          <Select
            value={draft.track}
            onValueChange={(value) => set({ track: value as ToolReleaseFeed['track'] })}
          >
            <SelectTrigger id="release-track" className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="patch">Patch releases</SelectItem>
              <SelectItem value="minor">Minor and patch releases</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>

      <p className="text-[10px] text-muted-foreground">
        Templates use {'{major}'}, {'{minor}'}, {'{patch}'}, {'{build}'}, {'{tag}'},{' '}
        {'{tagEncoded}'}, {'{version}'} and {'{arch}'}; the checksum URL also has {'{url}'} and{' '}
        {'{fileName}'}.
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field
          id="release-version-template"
          label="Version"
          help="Must render each published version’s number for its tag."
        >
          <Input
            id="release-version-template"
            value={draft.versionTemplate}
            onChange={(event) => set({ versionTemplate: event.target.value })}
            className="h-8 font-mono text-xs"
          />
        </Field>
        <div className="sm:col-span-2">
          <Field id="release-url-template" label="Download URL">
            <Input
              id="release-url-template"
              value={draft.urlTemplate}
              onChange={(event) => set({ urlTemplate: event.target.value })}
              placeholder="https://example.com/download/{tag}/tool-{version}-linux-{arch}.tar.gz"
              className="h-8 font-mono text-xs"
            />
          </Field>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <Field
            id="release-checksum-template"
            label="Publisher checksum URL"
            help="A release is drafted only with its publisher checksum: the digest on the line naming the file, or the only digest in the document."
          >
            <Input
              id="release-checksum-template"
              value={draft.checksum.urlTemplate}
              onChange={(event) =>
                set({ checksum: { ...draft.checksum, urlTemplate: event.target.value } })
              }
              className="h-8 font-mono text-xs"
            />
          </Field>
        </div>
        <Field id="release-checksum-algorithm" label="Checksum">
          <Select
            value={draft.checksum.algorithm}
            onValueChange={(value) =>
              set({
                checksum: { ...draft.checksum, algorithm: value as 'sha256' | 'sha512' },
              })
            }
          >
            <SelectTrigger id="release-checksum-algorithm" className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="sha256">SHA-256</SelectItem>
              <SelectItem value="sha512">SHA-512</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field id="release-arch-arm64" label="{arch} for arm64">
          <Input
            id="release-arch-arm64"
            value={draft.architectures.arm64 ?? ''}
            onChange={(event) =>
              set({ architectures: { ...draft.architectures, arm64: event.target.value } })
            }
            placeholder="arm64"
            className="h-8 font-mono text-xs"
          />
        </Field>
        <Field id="release-arch-x86_64" label="{arch} for x86_64">
          <Input
            id="release-arch-x86_64"
            value={draft.architectures.x86_64 ?? ''}
            onChange={(event) =>
              set({ architectures: { ...draft.architectures, x86_64: event.target.value } })
            }
            placeholder="x86_64"
            className="h-8 font-mono text-xs"
          />
        </Field>
        <Field
          id="release-expected-template"
          label="Expected version output"
          help="Empty: the followed version’s expected output with its version replaced."
        >
          <Input
            id="release-expected-template"
            value={draft.expectedTemplate ?? ''}
            onChange={(event) => set({ expectedTemplate: event.target.value })}
            className="h-8 font-mono text-xs"
          />
        </Field>
      </div>

      <div className="space-y-2 border-t pt-3">
        {(
          [
            [
              'enabled',
              'Follow releases',
              'Read the feed on each check and draft and build new releases.',
            ],
            [
              'autoPublish',
              'Publish when ready',
              'Publish a drafted release once it passes its checks. One awaiting security review still waits for an administrator.',
            ],
            [
              'autoRecommend',
              'Recommend when published',
              'Replace the recommended version with the release, only while it is still the version the release was drafted from.',
            ],
          ] as const
        ).map(([key, label, help]) => (
          <div key={key} className="flex items-start justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor={`release-${key}`} className="text-xs font-medium">
                {label}
              </Label>
              <p className="text-[11px] text-muted-foreground">{help}</p>
            </div>
            <Switch
              id={`release-${key}`}
              checked={draft[key]}
              onCheckedChange={(checked) => set({ [key]: checked })}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

const describeResult = (result: ToolReleaseCheck['results'][number]) => {
  const parts = [
    result.architecture,
    result.current && result.latest && result.latest !== result.current
      ? `${result.current} → ${result.latest}`
      : result.current,
    RESULT_LABELS[result.status] ?? result.status,
  ].filter(Boolean);
  return `${parts.join(' · ')}${result.detail ? `: ${result.detail}` : ''}`;
};

export function ToolReleaseFeedPanel({
  tool,
  disabled,
  onChanged,
}: {
  tool: ManagedTool;
  disabled: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const [draft, setDraft] = useState<ToolReleaseFeed | null>(null);
  const [busy, setBusy] = useState<'save' | 'remove' | 'check' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const feed = tool.releaseFeed ?? null;
  const check = tool.releaseCheck ?? null;

  const act = async (name: 'save' | 'remove' | 'check', action: () => Promise<unknown>) => {
    setBusy(name);
    setError(null);
    try {
      await action();
      if (name !== 'check') setDraft(null);
      await onChanged();
    } catch (reason) {
      setError(feedError(reason));
    } finally {
      setBusy(null);
    }
  };

  const source = feed
    ? (SOURCE_TYPES.find((item) => item.value === feed.source.type)?.label ?? feed.source.type)
    : null;

  return (
    <section className="space-y-3 rounded-lg border bg-muted/10 p-3" aria-label="Release feed">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <Radar className="h-3.5 w-3.5 text-muted-foreground" />
            <h4 className="text-xs font-semibold">Release feed</h4>
            {feed && (
              <Badge variant={feed.enabled ? 'secondary' : 'outline'} className="text-[10px]">
                {feed.enabled ? 'Following' : 'Paused'}
              </Badge>
            )}
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {feed
              ? `${source} ${feed.source.repository ?? feed.source.url ?? ''} · ${
                  feed.track === 'patch' ? 'patch releases' : 'minor and patch releases'
                } of each published line${feed.autoPublish ? ' · publishes when ready' : ''}${
                  feed.autoRecommend ? ' · recommends when published' : ''
                }`
              : 'New publisher releases are added by hand. Set up a feed to draft and build them automatically.'}
          </p>
        </div>
        {!draft && (
          <div className="flex gap-2">
            {feed?.enabled && (
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5"
                disabled={disabled || Boolean(busy)}
                onClick={() => void act('check', () => toolsService.checkReleases(tool.toolId))}
              >
                {busy === 'check' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Radar className="h-3.5 w-3.5" />
                )}
                Check now
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={disabled || Boolean(busy)}
              onClick={() => {
                setError(null);
                setDraft(feed ? structuredClone(feed) : emptyFeed());
              }}
            >
              <Pencil className="h-3.5 w-3.5" />
              {feed ? 'Edit feed' : 'Set up feed'}
            </Button>
          </div>
        )}
      </div>

      {error && <p className="whitespace-pre-line text-xs text-destructive">{error}</p>}

      {draft ? (
        <>
          <FeedForm draft={draft} onChange={setDraft} />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={Boolean(busy)}
              onClick={() =>
                void act('save', () => toolsService.update(tool.toolId, { releaseFeed: draft }))
              }
            >
              {busy === 'save' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Save feed
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={Boolean(busy)}
              onClick={() => setDraft(null)}
            >
              Cancel
            </Button>
            {feed && (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto gap-1.5 text-destructive"
                disabled={Boolean(busy)}
                onClick={() =>
                  void act('remove', () => toolsService.update(tool.toolId, { releaseFeed: null }))
                }
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove feed
              </Button>
            )}
          </div>
        </>
      ) : (
        check && (
          <div className="space-y-0.5 text-[11px] text-muted-foreground">
            <p>Last checked {new Date(check.checkedAt).toLocaleString()}</p>
            {check.results.length === 0 && <p>No published version to follow yet.</p>}
            {check.results.map((result, index) => (
              <p
                key={`${result.architecture ?? 'feed'}-${index}`}
                className={
                  ['DRAFT_FAILED', 'FEED_FAILED', 'CURRENT_NOT_IN_FEED'].includes(result.status)
                    ? 'text-amber-700 dark:text-amber-300'
                    : undefined
                }
              >
                {describeResult(result)}
              </p>
            ))}
          </div>
        )
      )}
    </section>
  );
}
