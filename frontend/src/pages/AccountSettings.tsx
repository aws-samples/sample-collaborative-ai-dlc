import { useTranslation } from 'react-i18next';
import { AgentCredentialScopeCard } from '@/components/settings/AgentCredentialScopeCard';
import { BrowserPushCard } from '@/components/settings/BrowserPushCard';
import { ChangePasswordCard } from '@/components/settings/ChangePasswordCard';
import { NotificationSettingsCard } from '@/components/settings/NotificationSettingsCard';
import { SlackAccountCard } from '@/components/settings/SlackAccountCard';
import { TeamsAccountCard } from '@/components/settings/TeamsAccountCard';
import { PageHeader } from '@/components/ui/page-header';
import { useAuth } from '@/contexts/AuthContext';
import type { User } from '@/services/auth';

function signedInAs(user: User) {
  const name = user.displayName?.trim();
  const email = user.email?.trim();
  if (name && email && name !== email) return `${name} · ${email}`;
  return name || email || user.username;
}

export default function AccountSettings() {
  const { t } = useTranslation();
  const { user } = useAuth();
  // Federated (hybrid / sso-only) users' passwords belong to their identity
  // provider; only local Cognito accounts can change theirs here.
  const localAccount = user?.identitySource === 'cognito';
  return (
    <div className="relative h-full overflow-y-auto">
      <div className="space-y-6">
        <div className="space-y-2">
          <PageHeader
            title={t('navigation.accountSettings')}
            subtitle={
              localAccount
                ? t('account.description')
                : t('account.federated', {
                    provider: user?.identityProvider
                      ? t('account.through', { name: user.identityProvider })
                      : '',
                  })
            }
          />
          {user ? (
            <p className="text-xs text-muted-foreground">
              {t('account.signedIn')}{' '}
              <span
                className="font-medium text-foreground"
                title={t('account.id', { id: user.userId })}
              >
                {signedInAs(user)}
              </span>
            </p>
          ) : null}
        </div>
        {localAccount && <ChangePasswordCard />}
        <AgentCredentialScopeCard scope="personal" />
        {/* Keyed by the person: what one person chose and did not save is not shown to the next. */}
        <NotificationSettingsCard key={user?.userId} />
        {user && <BrowserPushCard key={`push-${user.userId}`} userId={user.userId} />}
        <SlackAccountCard key={`slack:${user?.userId}`} />
        <TeamsAccountCard key={`teams:${user?.userId}`} />
      </div>
    </div>
  );
}
