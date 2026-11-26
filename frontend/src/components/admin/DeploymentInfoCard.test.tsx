import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import { DeploymentChip } from './DeploymentInfoCard';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('DeploymentChip', () => {
  it('names the environment and region in one compact chip', () => {
    vi.stubEnv('VITE_ENVIRONMENT', 'staging');
    vi.stubEnv('VITE_AWS_REGION', 'us-east-1');
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    render(<DeploymentChip />);

    const chip = screen.getByText('staging · us-east-1');
    expect(chip).toBeVisible();
    expect(chip.closest('[title]')).toHaveAttribute(
      'title',
      'Deployment https://aidlc.example.com',
    );
  });

  it('renders nothing when the deployment metadata is not configured', () => {
    vi.stubEnv('VITE_ENVIRONMENT', '');
    vi.stubEnv('VITE_AWS_REGION', '');
    const { container } = render(<DeploymentChip />);
    expect(container).toBeEmptyDOMElement();
  });
});
