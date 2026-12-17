import { api } from './api';

export interface CopilotAuthorizationStatus {
  status: 'not-connected' | 'connected' | 'reconnect-required' | 'revoked';
  revision: number;
  githubUserId?: string;
}
const base = '/agent-auth/copilot';
const validatedStatus = (value: CopilotAuthorizationStatus) => {
  if (
    !value ||
    !['not-connected', 'connected', 'reconnect-required', 'revoked'].includes(value.status) ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    (value.githubUserId !== undefined &&
      (typeof value.githubUserId !== 'string' || !/^\d+$/.test(value.githubUserId)))
  )
    throw new Error('The Copilot authorization service returned an unsupported status.');
  return value;
};
export const copilotAuthorizationService = {
  async status(signal?: AbortSignal) {
    return validatedStatus(await api.get<CopilotAuthorizationStatus>(`${base}/status`, { signal }));
  },
  async begin() {
    const result = await api.post<{ authorizationUrl: string }>(`${base}/authorize`, {});
    const url = new URL(result.authorizationUrl);
    if (
      url.origin !== 'https://github.com' ||
      url.pathname !== '/login/oauth/authorize' ||
      url.username ||
      url.password
    )
      throw new Error('The Copilot service returned an untrusted authorization URL.');
    return url.href;
  },
  async complete(code: string, state: string) {
    return validatedStatus(
      await api.post<CopilotAuthorizationStatus>(`${base}/callback`, { code, state }),
    );
  },
  async disconnect(revision: number) {
    await api.delete(`${base}/connection`, { revision });
    return copilotAuthorizationService.status();
  },
};
