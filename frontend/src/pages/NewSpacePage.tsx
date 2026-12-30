import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { CreateSpaceWizard } from '@/components/CreateSpaceWizard';
import { useProjectsCache } from '@/hooks/useProjectsCache';
import { isGitProvider } from '@/services/gitProvider';
import { useState } from 'react';
import { readCreateSpaceDraft } from '@/components/space/createSpaceDraft';

export default function NewSpacePage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [draft] = useState(() => {
    const saved = readCreateSpaceDraft();
    if (searchParams.get('resumeJira') === '1' && saved?.oauthTarget !== 'git') return saved;
    if (
      ['1', 'error'].includes(searchParams.get('resumeGit') ?? '') &&
      saved?.oauthTarget === 'git'
    )
      return saved;
    return null;
  });
  const { refreshCreated } = useProjectsCache();
  const provider = searchParams.get('gitProvider');
  const initialProvider = isGitProvider(provider) ? provider : '';
  const initialInstance =
    searchParams.get(initialProvider === 'github' ? 'githubInstance' : 'gitlabInstance') ||
    undefined;
  const returnTo = (location.state as { returnTo?: string } | null)?.returnTo;
  const close = () =>
    navigate(returnTo?.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/dashboard');

  return (
    <CreateSpaceWizard
      key={`${initialProvider}:${initialInstance ?? ''}`}
      initialProvider={initialProvider}
      initialInstance={initialInstance}
      resumeDraft={draft}
      gitAuthorizationFailed={searchParams.get('resumeGit') === 'error'}
      onClose={close}
      onCreated={refreshCreated}
    />
  );
}
