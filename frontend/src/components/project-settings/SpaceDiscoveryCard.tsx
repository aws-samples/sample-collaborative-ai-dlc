// Project Settings → General → Discovery: whether people who are not members
// can find this space in Browse spaces. The description they see there is the
// space's own description, edited in the General card.

import { useState } from 'react';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Compass } from 'lucide-react';
import { projectsService, type Project } from '@/services/projects';
import { invalidateProjects } from '@/hooks/useProjectsCache';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';

interface Props {
  project: Project;
  canEdit: boolean;
  onProjectUpdated: (updates: Partial<Project>) => void;
}

export function SpaceDiscoveryCard({ project, canEdit, onProjectUpdated }: Props) {
  // null until the Owner flips the switch, so it always shows the space's
  // current setting, including a fresher copy that arrives after the page opened.
  const [draft, setDraft] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult>(null);
  const [error, setError] = useState<string | null>(null);

  const current = project.discoverable ?? false;
  const discoverable = draft ?? current;
  const changed = draft !== null && draft !== current;

  const save = async () => {
    if (!changed) return;
    setSaving(true);
    setResult(null);
    try {
      const saved = await projectsService.update(project.id, { discoverable });
      onProjectUpdated({ discoverable: saved.discoverable ?? discoverable });
      setDraft(null);
      invalidateProjects();
      setResult('saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
      setResult('error');
    } finally {
      setSaving(false);
      setTimeout(() => setResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <SettingsCard
      icon={<Compass />}
      title="Discovery"
      description="Let people who are not members find this space and ask to join."
    >
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <Label htmlFor="space-discoverable" className="text-xs">
              Discoverable
            </Label>
            <p className="text-[11px] text-muted-foreground">
              Lists this space in Browse spaces with its name, description and Owners. Its intents,
              workflows and discussions stay members-only. Turning this off cancels pending
              requests.
            </p>
          </div>
          <Switch
            id="space-discoverable"
            checked={discoverable}
            onCheckedChange={setDraft}
            disabled={!canEdit || saving}
          />
        </div>
        {canEdit && (
          <SaveStatusButton
            onClick={save}
            disabled={!changed}
            saving={saving}
            label="Save Discovery"
            result={result}
            errorMessage={error}
          />
        )}
      </div>
    </SettingsCard>
  );
}
