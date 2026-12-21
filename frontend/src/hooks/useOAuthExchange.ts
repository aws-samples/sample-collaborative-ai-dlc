import { uiI18n } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { JiraPendingChoice } from '@/services/trackers';

type Result = {
  success?: boolean;
  error?: string;
  pendingChoice?: JiraPendingChoice;
  /** Self-managed GitLab host the token was issued by. */
  instance?: string;
};

/** Authorization codes are single use, including when React replays an effect. */
export function useOAuthExchange(
  callbackPath: string,
  provider: string,
  method: 'GET' | 'POST' = 'GET',
): Result | null {
  const [params] = useSearchParams();
  const code = params.get('code');
  const state = params.get('state') ?? '';
  const providerError = params.get('error');
  const [settled, setSettled] = useState<{ url: string; result: Result } | null>(null);
  const request = useRef<{ url: string; promise: Promise<Result> } | null>(null);
  const endpoint = `${import.meta.env.VITE_API_BASE_URL}${callbackPath}`;
  const query = code && !providerError ? new URLSearchParams({ code, state }).toString() : null;
  const url = query ? `${endpoint}?${query}` : null;
  useEffect(() => {
    if (!url || !query) return;
    let active = true;
    if (request.current?.url !== url) {
      // Long Entra codes exceed the API's query-string limit.
      const response =
        method === 'POST'
          ? fetch(endpoint, {
              method: 'POST',
              body: new URLSearchParams(query),
              referrerPolicy: 'no-referrer',
            })
          : fetch(url);
      request.current = { url, promise: response.then((res) => res.json()) };
    }
    request.current.promise.then(
      (result) => {
        if (active) setSettled({ url, result: result ?? {} });
      },
      () => {
        if (active)
          setSettled({
            url,
            result: {
              error: uiI18n.t('useOAuthExchange.couldNotConnectToProviderTryAgain', { provider }),
            },
          });
      },
    );
    return () => {
      active = false;
    };
  }, [url, query, endpoint, method, provider]);
  if (providerError)
    return {
      error:
        params.get('error_description') ||
        (providerError === 'access_denied'
          ? uiI18n.t('useOAuthExchange.authorizationWasNotGranted')
          : providerError),
    };
  if (!url)
    return {
      error: uiI18n.t('useOAuthExchange.theAuthorizationLinkIsIncompleteStartThe'),
    };
  return settled?.url === url ? settled.result : null;
}
