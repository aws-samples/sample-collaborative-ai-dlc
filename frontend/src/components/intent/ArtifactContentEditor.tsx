import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { artifactReference } from '@/contexts/artifactContent';
import { useEffect, useRef, useState } from 'react';
import { Check, Loader2, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CollaborativeTextarea } from '@/components/CollaborativeTextarea';
import { useAuth } from '@/contexts/AuthContext';
import { useIntent } from '@/contexts/IntentContext';
import { useCollaborativeArtifactContent } from '@/hooks/useCollaborativeArtifactContent';
import { intentsService, type IntentArtifact } from '@/services/intents';
import { generateColor } from '@/utils/colors';

// Inline collaborative markdown editor for a v2 artifact (post-hoc document
// editing). Yjs doc `intent-artifact-{intentId}-{artifactId}` — live remote
// cursors, diff-based merges, auto-save (2 s debounce) through the PUT content
// endpoint; Done flushes a final save and leaves editing. The backend stamps
// edit provenance, marks the downstream closure stale and re-derives.

export function ArtifactContentEditor({
  artifact,
  onDone,
}: {
  artifact: IntentArtifact;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const { projectId, intentId, reload, stageAccess } = useIntent();
  const { readOnly: spaceReadOnly } = useSpacePermissions();
  const readOnly = spaceReadOnly || !stageAccess(artifact.createdByStageInstanceId)?.decide;
  const { user } = useAuth();
  const userName = user?.displayName || user?.email || '';
  const [finishing, setFinishing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const {
    content,
    contentText,
    initContent,
    synced,
    awareness,
    remoteUsers,
    flush,
    documentReadOnly,
  } = useCollaborativeArtifactContent({
    projectId,
    intentId,
    // Older servers omit the key and use authored-id rooms.
    artifactId: artifact.collaborationKey ?? artifact.id,
    collaborationEpoch: artifact.collaborationEpoch,
    userName,
    userColor: generateColor(userName || artifact.id),
    enabled: true,
    readSaveVersion: async () => {
      const current = await intentsService.artifactEditState(
        projectId,
        intentId,
        artifactReference(artifact),
      );
      if (current.collaborationEpoch !== (artifact.collaborationEpoch ?? null))
        throw new Error(t('artifactContentEditor.artifactWasReplacedReloadBeforeEditing'));
      return current.editRevision;
    },
    onSaveError: (error) => {
      setSaveError(error instanceof Error ? error.message : t('artifactContentEditor.saveFailed'));
    },
    onAutoSave: readOnly
      ? undefined
      : async (value, version) => {
          await intentsService.updateArtifactContent(
            projectId,
            intentId,
            artifactReference(artifact),
            value,
            artifact.collaborationEpoch ?? null,
            version ?? null,
          );
          setSaveError(null);
        },
  });

  // Seed the shared doc with the persisted content once synced and the body
  // has loaded (first editor wins; later joiners see the live state). A body
  // that is too large or failed to load is never seeded: saving an empty doc
  // would overwrite the real body.
  const unavailable = artifact.contentUnavailable ?? null;
  const contentLoaded = artifact.content !== undefined && !unavailable;
  const seededRef = useRef(false);
  useEffect(() => {
    seededRef.current = false;
  }, [artifact.collaborationKey, artifact.contentKey, artifact.id, artifact.collaborationEpoch]);
  useEffect(() => {
    if (documentReadOnly || readOnly || !synced || !contentLoaded || seededRef.current) return;
    seededRef.current = true;
    initContent(artifact.content ?? '');
  }, [documentReadOnly, readOnly, synced, contentLoaded, initContent, artifact.content]);

  const finish = async () => {
    setFinishing(true);
    try {
      await flush();
      await reload();
      onDone();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('artifactContentEditor.saveFailed'));
    } finally {
      setFinishing(false);
    }
  };

  return (
    <div className="mt-2 space-y-2">
      <CollaborativeTextarea
        yText={contentText}
        awareness={awareness}
        value={content}
        disabled={documentReadOnly || readOnly || !synced || !contentLoaded}
        placeholder={
          unavailable
            ? t('artifactContentEditor.editingIsUnavailable')
            : !synced
              ? t('jiraConnectButton.connecting')
              : contentLoaded
                ? t('artifactContentEditor.documentContentMarkdown')
                : t('wizard.loadingOption')
        }
        className="min-h-64 rounded-md border bg-background p-3 font-mono text-xs leading-relaxed"
        rows={18}
      />
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          className="h-7 gap-1.5"
          onClick={finish}
          disabled={documentReadOnly || readOnly || finishing || !synced || !contentLoaded}
        >
          {finishing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
          {t('artifactContentEditor.done')}
        </Button>
        {!synced && (
          <span className="text-[11px] text-muted-foreground">
            {t('jiraConnectButton.connecting')}
          </span>
        )}
        {unavailable === 'too_large' && (
          <span className="text-[11px] text-destructive">
            {t('artifactContentEditor.thisDocumentIsTooLargeToLoad')}
          </span>
        )}
        {unavailable === 'error' && (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-destructive">
            {t('artifactBodyStatus.theDocumentCouldnTBeLoaded')}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => void reload()}
            >
              {t('common.retry')}
            </Button>
          </span>
        )}
        {remoteUsers.size > 0 && (
          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <Users className="h-3 w-3" />
            {remoteUsers.size} {uiI18n.t('quantities.otherLabel', { count: remoteUsers.size })}{' '}
            {t('artifactContentEditor.editing')}
          </span>
        )}
        {saveError && <span className="text-[11px] text-destructive">{saveError}</span>}
        <span className="ml-auto text-2xs text-muted-foreground/60">
          {t('artifactContentEditor.autoSavesAsYouTypeDownstreamArtifacts')}
        </span>
      </div>
    </div>
  );
}
