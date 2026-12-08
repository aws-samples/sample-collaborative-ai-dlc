import { Logger } from '@aws-lambda-powertools/logger';
import { ProviderError } from './errors.js';

const logger = new Logger({ persistentKeys: { component: 'git-instance-transport' } });

// An unattended API or OAuth exchange must not follow a redirect with credentials.
export const fetchGitInstance = async (fetchImpl, url, options, instance, label, codePrefix) => {
  if (!instance) return fetchImpl(url, options);
  let response;
  try {
    response = await fetchImpl(url, { ...options, redirect: 'manual' });
  } catch (error) {
    if (
      error instanceof ProviderError ||
      options.signal?.aborted ||
      error?.name === 'AbortError' ||
      error?.name === 'TimeoutError'
    ) {
      throw error;
    }
    const cause = error?.cause?.code ?? error?.name ?? 'UnknownError';
    logger.warn(`Could not reach ${label}`, { instance, cause });
    throw new ProviderError(502, `Could not reach ${label}. Check DNS, routing and TLS trust.`, {
      code: `${codePrefix}_UNREACHABLE`,
      cause,
    });
  }
  // Attachment downloads handle manual redirects themselves.
  if (options.redirect === 'manual') return response;
  if (
    (response.status >= 300 && response.status < 400) ||
    response.headers?.get?.('content-type')?.includes('text/html')
  ) {
    throw new ProviderError(
      502,
      `${label} returned a redirect or login page. The endpoint must accept unattended HTTPS requests.`,
      { code: `${codePrefix}_INTERACTIVE_LOGIN` },
    );
  }
  return response;
};
