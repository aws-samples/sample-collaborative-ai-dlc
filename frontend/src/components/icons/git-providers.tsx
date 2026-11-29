// Simple Icons SVG components for git providers.
// Replaces deprecated lucide-react brand icons (GitHub, Gitlab).
// Source: https://simpleicons.org

import type { GitProvider } from '@/services/gitProvider';

export const GitHubIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    aria-label="GitHub"
    className={className}
    fill="currentColor"
  >
    <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
  </svg>
);

export const GitLabIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    aria-label="GitLab"
    className={className}
    fill="currentColor"
  >
    <path d="M23.955 13.587l-1.342-4.135-2.664-8.189c-.135-.423-.73-.423-.867 0L16.418 9.45H7.582L4.919 1.263C4.783.84 4.185.84 4.05 1.264L1.386 9.45.044 13.587c-.121.375.014.789.331 1.023L12 23.054l11.625-8.443c.318-.235.453-.647.33-1.024" />
  </svg>
);

export const BitbucketIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    aria-label="Bitbucket"
    className={className}
    fill="currentColor"
  >
    <path d="M.778 1.213a.768.768 0 00-.768.892l3.263 19.81c.084.5.515.868 1.022.873H19.95a.772.772 0 00.77-.646l3.27-20.03a.768.768 0 00-.768-.891zM14.52 15.53H9.522L8.17 8.466h7.561z" />
  </svg>
);

// A generic branching-graph glyph; there is no brand mark to reproduce for a
// service that lives inside the AWS console.
export const CodeCommitIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    aria-label="AWS CodeCommit"
    className={className}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="6" cy="5" r="2.2" />
    <circle cx="6" cy="19" r="2.2" />
    <circle cx="18" cy="9" r="2.2" />
    <path d="M6 7.2v9.6" />
    <path d="M18 11.2c0 3.2-3.5 4.3-7.5 4.6-2.3.2-3.7.5-4.5 1.4" />
  </svg>
);

export const AzureReposIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    aria-label="Azure Repos"
    className={className}
    viewBox="0 0 24 24"
    fill="currentColor"
  >
    <path d="m22.5 2.5 0 18-6 3-9.8-10.1 9.8 2.1V4.1l-10 7.3L1.5 10l5-5.5 10-3.8v3.4z" />
  </svg>
);
const PROVIDER_ICON: Record<GitProvider, typeof GitHubIcon> = {
  'azure-devops': AzureReposIcon,
  github: GitHubIcon,
  gitlab: GitLabIcon,
  bitbucket: BitbucketIcon,
  codecommit: CodeCommitIcon,
};

export const GitProviderIcon = ({
  provider,
  className,
}: {
  provider: string | null | undefined;
  className?: string;
}) => {
  const Icon = provider ? PROVIDER_ICON[provider as GitProvider] : null;
  return Icon ? <Icon className={className} /> : null;
};
