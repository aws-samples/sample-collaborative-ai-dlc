import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { ShieldUser, UsersRound } from 'lucide-react';
import { useIntent } from '@/contexts/IntentContext';
import { isNativeIntent } from '@/lib/nativeIntent';
import type { GateResponsibility } from '@/services/stageResponsibilities';
import {
  StageResponsibilitiesTable,
  StageRoleEnforcementOffNotice,
} from '@/components/stage-responsibilities/StageResponsibilitiesTable';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export function StagePermissionNotice({
  stage,
  review = false,
  access,
  stageLabel,
}: {
  stage?: GateResponsibility;
  access?: GateResponsibility['access'];
  review?: boolean;
  stageLabel?: string | null;
}) {
  const { t } = useTranslation();
  const { projectId, intentId, enforceStageRoles, stageAccessLoading, detail } = useIntent();
  // A native intent has no stages to list responsibilities for.
  const native = isNativeIntent(detail?.intent);
  const noun = review
    ? uiI18n.t('stagePermissionNotice.feedback')
    : uiI18n.t('questionEditor.answers');
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {stageLabel && (
        <>
          <span className="font-medium text-foreground">{stageLabel}</span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <span>
        {!access
          ? stageAccessLoading
            ? t('stagePermissionNotice.checkingStagePermissions')
            : t('stagePermissionNotice.stagePermissionsUnavailable')
          : access.decide
            ? review
              ? t('stagePermissionNotice.youCanMakeThisDecision')
              : t('stagePermissionNotice.youCanEditAndSubmitAnswers')
            : access.edit
              ? t('stagePermissionNotice.youCanEditNoun', { noun })
              : t('stagePermissionNotice.youHaveReadOnlyAccessToThis')}
      </span>
      <Popover>
        <PopoverTrigger
          aria-label={t('stagePermissionNotice.whoCanAct')}
          title={t('stagePermissionNotice.whoCanAct')}
        >
          <ShieldUser size={16} />
        </PopoverTrigger>
        <PopoverContent className="w-80 space-y-3">
          {enforceStageRoles === false && <StageRoleEnforcementOffNotice />}
          {enforceStageRoles !== false && !stage && access && (
            <p>{t('stagePermissionNotice.noRolesAreConfiguredSpaceOwnersAnd')}</p>
          )}
          {stage &&
            (stage.reason === 'unmapped' ? (
              <p>{t('stagePermissionNotice.noRolesAreConfiguredSpaceOwnersAnd')}</p>
            ) : (
              <>
                <table className="w-full border text-left text-sm">
                  <tbody>
                    {(['decisionMakers', 'contributors'] as const).map((key) => (
                      <tr className="border-b" key={key}>
                        <th className="p-2">
                          {key === 'decisionMakers'
                            ? t('stageResponsibilitiesFields.decisionMakers')
                            : t('stageResponsibilitiesFields.contributors')}
                          <small className="block font-normal">
                            {key === 'decisionMakers'
                              ? review
                                ? t('stagePermissionNotice.canEditFeedbackAndDecide')
                                : t('stagePermissionNotice.canEditAndSubmitAnswers')
                              : t('stagePermissionNotice.canEditNoun', { noun })}
                          </small>
                        </th>
                        <td className="p-2">
                          {stage[key].map((p) => p.name || p.email || p.userId).join(', ') ||
                            t('common.none')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {stage.reason === 'contributors' && (
                  <p>{t('stagePermissionNotice.noCurrentMemberHasADecisionMaker')}</p>
                )}
                {stage.reason === 'owners' && (
                  <p>{t('stagePermissionNotice.noCurrentMemberHasADecisionMaker2')}</p>
                )}
              </>
            ))}
          {!native && (
            <Dialog>
              <DialogTrigger className="flex items-center gap-2">
                <UsersRound size={16} />
                {t('stageResponsibilitiesFields.stageResponsibilities')}
              </DialogTrigger>
              <DialogContent className="max-h-[80vh] overflow-auto sm:max-w-4xl">
                <DialogTitle>{t('stageResponsibilitiesFields.stageResponsibilities')}</DialogTitle>
                <StageResponsibilitiesTable projectId={projectId} intentId={intentId} />
              </DialogContent>
            </Dialog>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
