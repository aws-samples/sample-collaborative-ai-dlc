import { ProviderError } from './errors.js';

const RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const requiredConnectionScopes = ['vso.code_write', 'vso.work_write', 'vso.profile'];
const scopes = [...requiredConnectionScopes.map((s) => `${RESOURCE}/${s}`), 'offline_access'].join(
  ' ',
);
export const validTenant = (tenant) =>
  typeof tenant === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tenant);
const endpoint = (tenant, path) => {
  if (!validTenant(tenant))
    throw new ProviderError(503, 'Configure the Microsoft Entra directory (tenant) ID');
  return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/${path}`;
};
async function exchange({ clientId, clientSecret, tenant, fetchImpl = fetch }, grant) {
  const res = await fetchImpl(endpoint(tenant, 'token'), {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      scope: scopes,
      ...grant,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok && grant.grant_type === 'refresh_token') {
    if (['invalid_grant', 'interaction_required', 'consent_required'].includes(data?.error)) {
      throw new ProviderError(400, 'Reconnect your Azure Repos account to renew access', {
        code: 'CREDENTIAL_REFRESH_FAILED',
        scope: 'credential',
      });
    }
    // A rejected app secret or unavailable token endpoint affects the platform.
    const status = res.status === 429 || res.status >= 500 ? res.status : 502;
    throw new ProviderError(status, 'Microsoft Entra token refresh failed');
  }
  if (!res.ok || !data?.access_token)
    throw new ProviderError(res.ok ? 502 : res.status, 'Microsoft Entra token exchange failed');
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || grant.refresh_token,
    expiresIn: data.expires_in,
    tokenType: data.token_type,
    scope: data.scope,
  };
}
export const oauth = {
  secretEnvName: 'AZURE_DEVOPS_OAUTH_SECRET_NAME',
  redirectUriEnvName: 'AZURE_DEVOPS_OAUTH_REDIRECT_URI',
  requiredConnectionScopes,
  scopes,
  normalizeScope: (scope) =>
    scope.startsWith(`${RESOURCE}/`) ? scope.slice(RESOURCE.length + 1) : scope,
  buildAuthorizeUrl: ({ clientId, redirectUri, state, tenant }) =>
    `${endpoint(tenant, 'authorize')}?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes, state })}`,
  exchangeCode: (opts) =>
    exchange(opts, {
      grant_type: 'authorization_code',
      code: opts.code,
      redirect_uri: opts.redirectUri,
    }),
  refreshAccessToken: (opts) =>
    exchange(opts, { grant_type: 'refresh_token', refresh_token: opts.refreshToken }),
};
