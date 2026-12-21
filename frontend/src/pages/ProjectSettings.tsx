import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Project Settings — tabbed settings page for a v2 project, sharing the
// Platform Admin design language (SettingsCard shells, status pills, icon
// tabs, URL-synced ?tab=). Each tab is a self-contained component under
// components/project-settings/; this page only loads the project and routes
// between tabs.

import { useState, useEffect, useCallback } from 'react';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useParams, useNavigate, useSearchParams } from 'react-router';
import { projectsService, type Project } from '@/services/projects';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  ArrowLeft,
  Bell,
  Bot,
  Boxes,
  ClipboardList,
  GitBranch,
  Settings2,
  Users,
  XCircle,
} from 'lucide-react';
import { GeneralTab } from '@/components/project-settings/GeneralTab';
import { MembersTab } from '@/components/project-settings/MembersTab';
import { AgentTab } from '@/components/project-settings/AgentTab';
import { RepositoriesTab } from '@/components/project-settings/RepositoriesTab';
import { TrackersTab } from '@/components/project-settings/TrackersTab';
import { EnvironmentTab } from '@/components/project-settings/EnvironmentTab';
import { NotificationsTab } from '@/components/project-settings/NotificationsTab';

const TAB_IDS = [
  'general',
  'members',
  'agent',
  'environment',
  'source-control',
  'trackers',
  'notifications',
] as const;
type TabId = (typeof TAB_IDS)[number];
const DEFAULT_TAB: TabId = 'general';

const isTabId = (value: string | null): value is TabId =>
  value !== null && (TAB_IDS as readonly string[]).includes(value);

const ROLE_LABELS: Record<string, string> = {
  get owner() {
    return uiI18n.t('settings.owner');
  },
  get member() {
    return uiI18n.t('settings.member');
  },
  get viewer() {
    return uiI18n.t('settings.viewer');
  },
};

interface SettingsCacheEntry {
  data: Project;
  fetchedAt: number;
}

const settingsCache = new Map<string, SettingsCacheEntry>();

/** @internal Test-only — reset module cache between test runs. */
export function clearSettingsCacheForTests() {
  settingsCache.clear();
}

export default function ProjectSettings() {
  const { t } = useTranslation();
  const { canManage } = useSpacePermissions();
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();

  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab: TabId = isTabId(tabParam) ? tabParam : DEFAULT_TAB;

  const selectTab = (value: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === DEFAULT_TAB) next.delete('tab');
        else next.set('tab', value);
        return next;
      },
      { replace: true },
    );
  };

  const cached = projectId ? settingsCache.get(projectId) : null;
  const [project, setProject] = useState<Project | null>(cached?.data ?? null);
  const [loading, setLoading] = useState(!cached?.data);
  const [error, setError] = useState<string | null>(null);

  const loadProject = useCallback(async () => {
    if (!projectId) return;
    try {
      const proj = await projectsService.get(projectId);
      if (proj.kind !== 'v2') {
        navigate(`/space/${projectId}`, { replace: true });
        return;
      }
      setProject(proj);
      settingsCache.set(projectId, { data: proj, fetchedAt: Date.now() });
    } catch (err) {
      setError(err instanceof Error ? err.message : uiI18n.t('settings.loadError'));
    } finally {
      setLoading(false);
    }
  }, [projectId, navigate]);

  useEffect(() => {
    loadProject();
  }, [loadProject]);

  // Tabs mutate slices of the project (name, models, …) — merge them in
  // without a full refetch, and keep the cached copy in step so returning to
  // settings starts from what was saved here. The cache is written here, not
  // in the state updater: React may run an updater late or not at all (a save
  // that finishes after the page has unmounted), and each save is merged onto
  // the cached copy so saves that finish close together all keep their fields.
  const applyProjectUpdates = (updates: Partial<Project>) => {
    const id = project?.id;
    if (!id) return;
    const base = settingsCache.get(id)?.data ?? project;
    settingsCache.set(id, {
      data: { ...base, ...updates },
      fetchedAt: settingsCache.get(id)?.fetchedAt ?? Date.now(),
    });
    // The route may have moved to another space while the save was in flight.
    setProject((prev) => (prev && prev.id === id ? { ...prev, ...updates } : prev));
  };

  const userRole = project?.userRole;
  const canEdit = canManage ?? userRole === 'owner';

  if (!projectId) return <div className="p-6">{t('space.notFound')}</div>;

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="space-y-6">
        {/* Header */}
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2 gap-1.5"
            onClick={() => navigate(`/space/${projectId}`)}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('settings.back')}
          </Button>
          <div className="h-5 w-px bg-border" />
          <div className="min-w-0">
            <h1 className="truncate text-xl font-bold tracking-tight">
              {project?.name ?? t('settings.space')}
            </h1>
            {!canEdit && (
              <p className="mt-0.5 text-sm text-muted-foreground">{t('settings.ownerOnly')}</p>
            )}
          </div>
          {userRole && (
            <Badge
              variant="outline"
              className="ml-auto border-transparent bg-muted text-[10px] text-muted-foreground"
            >
              {ROLE_LABELS[userRole]}
            </Badge>
          )}
        </div>

        {error && (
          <p className="flex items-center gap-1.5 text-sm text-destructive">
            <XCircle className="h-4 w-4 shrink-0" /> {error}
          </p>
        )}

        {loading ? (
          <div className="space-y-4">
            <Skeleton className="h-10 w-96" />
            <Skeleton className="h-48 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : project ? (
          <Tabs value={activeTab} onValueChange={selectTab}>
            <TabsList className="h-10 max-w-full gap-1 overflow-x-auto bg-muted/60 p-1">
              <TabsTrigger value="general" className="gap-1.5 px-3.5">
                <Settings2 className="h-3.5 w-3.5" /> {t('settings.general')}
              </TabsTrigger>
              <TabsTrigger value="members" className="gap-1.5 px-3.5">
                <Users className="h-3.5 w-3.5" /> {t('settings.members')}
              </TabsTrigger>
              <TabsTrigger value="agent" className="gap-1.5 px-3.5">
                <Bot className="h-3.5 w-3.5" /> {t('settings.agent')}
              </TabsTrigger>
              <TabsTrigger value="environment" className="gap-1.5 px-3.5">
                <Boxes className="h-3.5 w-3.5" /> {t('wizard.environment')}
              </TabsTrigger>
              <TabsTrigger value="source-control" className="gap-1.5 px-3.5">
                <GitBranch className="h-3.5 w-3.5" /> {t('settings.source')}
              </TabsTrigger>
              <TabsTrigger value="trackers" className="gap-1.5 px-3.5">
                <ClipboardList className="h-3.5 w-3.5" /> {t('settings.trackers')}
              </TabsTrigger>
              <TabsTrigger value="notifications" className="gap-1.5 px-3.5">
                <Bell className="h-3.5 w-3.5" /> {t('navigation.notifications')}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="general" className="mt-5">
              <GeneralTab
                project={project}
                canEdit={canEdit}
                onProjectUpdated={applyProjectUpdates}
              />
            </TabsContent>

            <TabsContent value="members" className="mt-5">
              <MembersTab projectId={projectId} userRole={userRole} />
            </TabsContent>

            <TabsContent value="agent" className="mt-5">
              <AgentTab
                project={project}
                canEdit={canEdit}
                onProjectUpdated={applyProjectUpdates}
              />
            </TabsContent>

            <TabsContent value="environment" className="mt-5">
              <EnvironmentTab
                project={project}
                canEdit={canEdit}
                onProjectUpdated={applyProjectUpdates}
              />
            </TabsContent>

            <TabsContent value="source-control" className="mt-5">
              <RepositoriesTab project={project} canEdit={canEdit} reload={loadProject} />
            </TabsContent>

            <TabsContent value="trackers" className="mt-5">
              <TrackersTab project={project} canEdit={canEdit} reload={loadProject} />
            </TabsContent>
            <TabsContent value="notifications" className="mt-5">
              <NotificationsTab projectId={projectId} canEdit={canEdit} />
            </TabsContent>
          </Tabs>
        ) : null}
      </div>
    </div>
  );
}
