import { sprintPhaseLabel } from '@/lib/displayNames';
import { uiI18n } from '@/lib/i18n';
import type { ProjectAgentInfo, StuckDetection, VelocityMetrics } from '@/hooks/useObservability';
import { effectiveSprintStatus } from '@/lib/sprintStatus';

export interface Highlight {
  text: string;
}
export interface Lowlight {
  text: string;
}
export interface Risk {
  text: string;
  severity: 'high' | 'medium';
}
export interface ActionItem {
  text: string;
  done: boolean;
}

/** Estimate remaining time based on velocity and remaining tasks */
function estimateEta(
  progress: ProjectAgentInfo['progress'],
  velocity: VelocityMetrics | undefined,
): string | null {
  if (!progress || !velocity || velocity.tasksPerHour <= 0) return null;
  const remaining = progress.taskCount - progress.taskDoneCount;
  if (remaining <= 0) return null;
  const hoursLeft = remaining / velocity.tasksPerHour;
  if (hoursLeft < 1 / 60) return null;
  if (hoursLeft < 1)
    return uiI18n.t('buildInsights.valueMinRemaining', { value: Math.round(hoursLeft * 60) });
  return uiI18n.t('buildInsights.valueHRemaining', { value: Math.round(hoursLeft * 10) / 10 });
}

export function buildInsights(
  projects: ProjectAgentInfo[],
  stuckDetections: StuckDetection[],
  velocityMap: Record<string, VelocityMetrics>,
): { highlights: Highlight[]; lowlights: Lowlight[]; risks: Risk[]; actions: ActionItem[] } {
  const highlights: Highlight[] = [];
  const lowlights: Lowlight[] = [];
  const risks: Risk[] = [];
  const actions: ActionItem[] = [];

  const totalProjects = projects.length;
  const activeCount = projects.filter((p) => {
    const s = effectiveSprintStatus(p.sprint);
    return s === 'running' || s === 'waiting';
  }).length;
  const completedSprints = projects.filter(
    (p) => effectiveSprintStatus(p.sprint) === 'passed',
  ).length;
  const prCreated = projects.filter((p) => p.sprint?.prUrl).length;

  // ── Calm state (no agents running) ──────────────────────────────────────
  if (activeCount === 0) {
    if (totalProjects === 0) {
      highlights.push({ text: uiI18n.t('buildInsights.noSpacesYetCreateASpaceTo') });
      return { highlights, lowlights, risks, actions };
    }
    highlights.push({
      text: uiI18n.t('quantities.workspace', { count: totalProjects }),
    });
    if (completedSprints > 0) {
      highlights.push({
        text: uiI18n.t('quantities.completed', { count: completedSprints }),
      });
    }
    if (prCreated > 0) {
      highlights.push({ text: uiI18n.t('quantities.pr', { count: prCreated }) });
      actions.push(
        ...projects
          .filter((p) => p.sprint?.prUrl)
          .map((p) => ({
            text: uiI18n.t('buildInsights.reviewPRForName', { name: p.project.name }),
            done: false,
          })),
      );
    }
    // Show where each project is paused (useful, not confusing)
    for (const { project, sprint } of projects) {
      if (!sprint) {
        lowlights.push({
          text: uiI18n.t('buildInsights.nameNoSprintStarted', { name: project.name }),
        });
        continue;
      }
      const status = effectiveSprintStatus(sprint);
      const phase = sprint.phase
        ? sprintPhaseLabel(sprint.phase.charAt(0) + sprint.phase.slice(1).toLowerCase())
        : null;
      if (status === 'passed' || status === 'completed') continue; // already counted above
      if (status === 'failed') {
        risks.push({
          text: uiI18n.t('buildInsights.nameLastSprintFailedAtValuePhase', {
            name: project.name,
            value: phase ?? uiI18n.t('common.unknownLower'),
          }),
          severity: 'high',
        });
      } else if (phase) {
        lowlights.push({
          text: uiI18n.t('buildInsights.nameSprintPausedAtPhasePhase', {
            name: project.name,
            phase,
          }),
        });
      }
    }
    return { highlights, lowlights, risks, actions };
  }

  // ── Active state ─────────────────────────────────────────────────────────
  for (const { project, sprint, progress } of projects) {
    if (!sprint) continue;
    const { phase, prUrl, id: sprintId } = sprint;
    const status = effectiveSprintStatus(sprint);

    if (status === 'passed' || status === 'completed') {
      highlights.push({
        text: uiI18n.t('buildInsights.nameSprintCompleted', { name: project.name }),
      });
      if (prUrl)
        actions.push({
          text: uiI18n.t('buildInsights.reviewPRForName', { name: project.name }),
          done: false,
        });
      continue;
    }

    if (status !== 'running' && status !== 'waiting') continue;

    const phaseLabel = phase
      ? sprintPhaseLabel(phase.charAt(0) + phase.slice(1).toLowerCase())
      : uiI18n.t('common.unknown');

    if (phase === 'INCEPTION') {
      if (progress?.taskCount && progress.taskCount > 0) {
        highlights.push({
          text: uiI18n.t(
            'buildInsights.nameInceptionRequirementCountReqUserStoryCountStoriesTaskCount',
            {
              name: project.name,
              requirementCount: progress.requirementCount,
              userStoryCount: progress.userStoryCount,
              taskCount: progress.taskCount,
            },
          ),
        });
      } else if (progress?.requirementCount) {
        highlights.push({
          text: uiI18n.t('buildInsights.nameInceptionRequirementCountRequirementsAnalyzed', {
            name: project.name,
            requirementCount: progress.requirementCount,
          }),
        });
      } else {
        highlights.push({
          text: uiI18n.t('buildInsights.namePhaseLabelPhaseInProgress', {
            name: project.name,
            phaseLabel,
          }),
        });
      }
    } else if (phase === 'CONSTRUCTION') {
      const done = progress?.taskDoneCount ?? 0;
      const total = progress?.taskCount ?? 0;
      const vel = sprintId ? velocityMap[sprintId] : undefined;
      if (total > 0) {
        const pct = Math.round((done / total) * 100);
        const eta = estimateEta(progress, vel);
        highlights.push({
          text: uiI18n.t('buildInsights.nameConstructionDoneTotalTasksPctValue', {
            name: project.name,
            done,
            total,
            pct,
            value: progress?.codeFileCount ?? 0,
            valueNext: eta ? ` · ${eta}` : '',
          }),
        });
        if (done === total)
          highlights.push({
            text: uiI18n.t('buildInsights.nameAllTotalTasksComplete', {
              name: project.name,
              total,
            }),
          });
      } else {
        highlights.push({
          text: uiI18n.t('buildInsights.namePhaseLabelPhaseInProgress', {
            name: project.name,
            phaseLabel,
          }),
        });
      }
    } else if (phase === 'REVIEW') {
      highlights.push({
        text: uiI18n.t('buildInsights.nameCodeReviewInProgress', { name: project.name }),
      });
      if (prUrl)
        actions.push({
          text: uiI18n.t('buildInsights.approvePRForName', { name: project.name }),
          done: false,
        });
    } else {
      highlights.push({
        text: uiI18n.t('buildInsights.namePhaseLabelPhaseInProgress', {
          name: project.name,
          phaseLabel,
        }),
      });
    }

    // Velocity (non-construction phases, or declining)
    const vel = sprintId ? velocityMap[sprintId] : undefined;
    if (phase !== 'CONSTRUCTION') {
      if (vel?.trend === 'declining' && Math.abs(vel.trendPct) > 20) {
        lowlights.push({
          text: uiI18n.t('buildInsights.nameVelocityDownValueTasksPerHourTasksHr', {
            name: project.name,
            value: Math.abs(vel.trendPct),
            tasksPerHour: vel.tasksPerHour,
          }),
        });
      } else if (vel?.trend === 'improving') {
        highlights.push({
          text: uiI18n.t('buildInsights.nameVelocityImprovingTrendPctTasksPerHourTasksHr', {
            name: project.name,
            trendPct: vel.trendPct,
            tasksPerHour: vel.tasksPerHour,
          }),
        });
      }
    }
  }

  // ── L2 stuck detections ──────────────────────────────────────────────────
  for (const d of stuckDetections) {
    if (d.reason === 'blocked_question') {
      risks.push({
        text: `[${uiI18n.t('buildInsights.critical')}] ${d.projectName} — ${d.message}`,
        severity: 'high',
      });
      actions.push({
        text: uiI18n.t('buildInsights.answerPendingQuestionForProjectName', {
          projectName: d.projectName,
        }),
        done: false,
      });
    } else if (d.reason === 'repeated_tool') {
      risks.push({
        text: `[${uiI18n.t('buildInsights.high')}] ${d.projectName} — ${d.message}`,
        severity: 'high',
      });
      actions.push({
        text: uiI18n.t('buildInsights.investigateRetryLoopInProjectName', {
          projectName: d.projectName,
        }),
        done: false,
      });
    } else if (d.reason === 'idle') {
      lowlights.push({ text: `${d.projectName} — ${d.message}` });
    }
  }

  // Fallback
  if (highlights.length === 0 && lowlights.length === 0 && risks.length === 0) {
    highlights.push({ text: uiI18n.t('buildInsights.agentsRunningCollectingData') });
  }

  return { highlights, lowlights, risks, actions };
}
