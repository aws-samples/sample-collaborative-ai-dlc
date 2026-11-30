import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';

const detail = {
  intent: {
    id: 'i1',
    projectId: 'p1',
    status: 'RUNNING',
    credentialConnection: {
      mode: 'bedrock',
      backend: 'bedrock',
      mechanism: 'assume-role',
      source: 'platform',
      connectionId: null,
      connectionRevision: null,
      policyRevision: null,
      configuration: {},
    },
  },
};
vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({ detail, compiled: null, initializationPhasePaths: [] }),
}));

import { IntentConfigurationDialog } from './IntentConfigurationDialog';

describe('IntentConfigurationDialog', () => {
  it('calls a role-based connection a credential, not a key', () => {
    render(<IntentConfigurationDialog open onOpenChange={() => {}} />);
    expect(screen.getByText(/· platform credential$/)).toBeInTheDocument();
    expect(screen.queryByText(/platform key/)).not.toBeInTheDocument();
  });
});
