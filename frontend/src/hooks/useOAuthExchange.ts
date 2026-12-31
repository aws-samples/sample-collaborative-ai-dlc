import { uiI18n } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, ApiError } from '@/services/api';
import type { JiraPendingChoice } from '@/services/trackers';

type Result = {
  success?: boolean;
  error?: string;
  pendingChoice?: JiraPendingChoice;
  /** Self-managed GitLab host the token was issued by. */
  instance?: string;
};

/**
 * Sends the code and state of a provider redirect to the API, as the person
 * who is signed in: the API stores the grant only for the account that started
 * the authorization. Authorization codes are single use, including when React
 * replays an effect.
 */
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
  const query = code && !providerError ? new URLSearchParams({ code, state }).toString() : null;
  const url = query ? `${callbackPath}?${query}` : null;
  useEffect(() => {
    if (!url || !query) return;
    let active = true;
    if (request.current?.url !== url) {
      // Long Entra codes exceed the API's query-string limit.
      const response =
        method === 'POST'
          ? api.postForm<Result>(callbackPath, new URLSearchParams(query), {
              referrerPolicy: 'no-referrer',
            })
          : api.get<Result>(url);
      request.current = { url, promise: response };
    }
    request.current.promise.then(
      (result) => {
        if (active) setSettled({ url, result: result ?? {} });
      },
      (error: unknown) => {
        if (!active) return;
        // The API's own answer says what went wrong; anything else (no
        // connection, a response that is not the API's) gets the general text.
        const reason = error instanceof ApiError ? error.body?.error : undefined;
        setSettled({
          url,
          result: {
            error:
              typeof reason === 'string' && reason
                ? reason
                : uiI18n.t('useOAuthExchange.couldNotConnectToProviderTryAgain', { provider }),
          },
        });
      },
    );
    return () => {
      active = false;
    };
  }, [url, query, callbackPath, method, provider]);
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
