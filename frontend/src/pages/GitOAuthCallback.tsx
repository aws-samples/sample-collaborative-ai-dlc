import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { OAuthCallbackShell } from '@/components/OAuthCallbackShell';
import { useOAuthReturnPath } from '@/hooks/useOAuthReturnPath';
import { useOAuthExchange } from '@/hooks/useOAuthExchange';
import { getTrackerProvider } from '@/lib/trackerProviders';
import { clearGitRepositoryCache } from '@/services/gitProvider';

export function GitOAuthCallback({ trackerProviderId }: { trackerProviderId: string }) {
  const navigate = useNavigate();
  const meta = getTrackerProvider(trackerProviderId);
  const { back, resume } = useOAuthReturnPath();
  const result = useOAuthExchange(meta.callbackPath, meta.tabLabel, meta.callbackMethod);
  const provider = trackerProviderId.replace(/-issues$/, '');
  useEffect(() => {
    if (!result?.success) return;
    clearGitRepositoryCache(provider, result.instance);
    const query = new URLSearchParams({ reopenCreateSpace: '1', gitProvider: provider });
    if (provider === 'gitlab' && result.instance) query.set('gitlabInstance', result.instance);
    const timer = setTimeout(() => navigate(resume ?? `${back}?${query}`, { replace: true }), 1500);
    return () => clearTimeout(timer);
  }, [navigate, provider, back, resume, result?.success, result?.instance]);
  return (
    <OAuthCallbackShell
      status={!result ? 'loading' : result.success ? 'success' : 'error'}
      providerLabel={meta.tabLabel}
      errorMessage={result?.error}
      backTo={back}
    />
  );
}
