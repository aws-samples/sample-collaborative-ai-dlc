import type { IntentOutput } from '@/services/intents';

export type LocalPhase =
  | 'idle'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'resuming'
  | 'checking'
  | 'review'
  | 'reviewed'
  | 'interrupted'
  | 'stopping'
  | 'stopped'
  | 'succeeded'
  | 'failed';

export interface LocalState {
  version: string;
  token: string;
  phase: LocalPhase;
  runId: string | null;
  startedAt: string | null;
  error: string | null;
  stageState: string | null;
  outputs: IntentOutput[];
  gate: { id: string; text: string; option: string } | null;
  answer: { text: string; answer: string } | null;
  artifacts: { id: string; title: string; content: string }[];
  verification: {
    artifactAnchored: boolean;
    sessionPreserved: boolean;
    outputs: number;
    metrics: number;
  } | null;
  localTask: {
    title: string;
    prompt: string;
    repository: string;
    workspaceDir: string;
    baseSha: string;
    checks: 'node-test' | 'none';
    useCommittedHead?: boolean;
  } | null;
  review: {
    workspaceDir: string;
    checks: { status: string; output: string; tests?: number };
  } | null;
  archived: boolean;
  history: { id: string; title: string; phase: LocalPhase; startedAt: string; archived: boolean }[];
}

export interface LocalTaskInput {
  repository: string;
  title: string;
  prompt: string;
  checks: 'node-test' | 'none';
  useCommittedHead?: boolean;
}

export interface LocalCopilotApi {
  state(signal?: AbortSignal): Promise<LocalState>;
  start(token: string, task?: LocalTaskInput): Promise<void>;
  answer(token: string, runId: string, humanTaskId: string, answer: string): Promise<void>;
  stop(token: string, runId: string): Promise<void>;
  select(token: string, runId: string): Promise<void>;
}

// Development-only same-origin API. The production Cognito API is not involved.
const request = async (action: string, options: RequestInit = {}) => {
  const headers = new Headers(options.headers);
  headers.set('X-Local-Copilot-Access', localStorage.getItem('aidlc.local.access') ?? '');
  const response = await fetch(`/__local-copilot/${action}`, {
    ...options,
    cache: 'no-store',
    credentials: 'omit',
    headers,
  });
  if (!response.headers.get('content-type')?.includes('application/json'))
    throw new Error('Start the local UI with node scripts/copilot-local-ui.mjs, not Vite alone.');
  if (!response.ok) {
    const body = await response.json();
    throw new Error(
      typeof body.error === 'string' ? body.error : `Local request failed (${response.status}).`,
    );
  }
  return response;
};

const post = async (action: string, token: string, body: object) => {
  await request(action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Local-Copilot-Token': token },
    body: JSON.stringify(body),
  });
};

export const localCopilotApi: LocalCopilotApi = {
  async state(signal) {
    const response = await request('state', { signal });
    return response.json();
  },
  start: (token, task) => post('start', token, task ?? {}),
  answer: (token, runId, humanTaskId, answer) =>
    post('answer', token, { runId, humanTaskId, answer }),
  stop: (token, runId) => post('stop', token, { runId }),
  select: (token, runId) => post('select', token, { runId }),
};
