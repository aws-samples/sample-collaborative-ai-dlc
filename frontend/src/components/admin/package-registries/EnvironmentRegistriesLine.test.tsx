// The read-only line every signed-in user sees for an environment: the name
// and the tool family of each selected registry, and nothing else.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const listForEnvironment = vi.hoisted(() => vi.fn());
vi.mock('@/services/packageRegistries', () => ({
  packageRegistriesService: { listForEnvironment },
}));

import { registryFixture } from '@/test/packageRegistryFixtures';
import { EnvironmentRegistriesLine } from './EnvironmentRegistriesLine';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('EnvironmentRegistriesLine', () => {
  it('names each registry with its tool family', async () => {
    listForEnvironment.mockResolvedValue({
      registries: [
        { name: 'Corp npm', family: 'npm' },
        { name: 'Corp maven', family: 'maven' },
        { name: 'Corp python', family: 'python' },
      ],
    });
    render(<EnvironmentRegistriesLine environmentId="java" />);

    expect(await screen.findByTestId('environment-registries-line')).toHaveTextContent(
      /^Package registries: Corp npm \(npm\), Corp maven \(Maven\), Corp python \(Python\)$/,
    );
    expect(listForEnvironment).toHaveBeenCalledWith('java');
  });

  it('shows only name and family even when the answer carries more', async () => {
    // A platform administrator gets the full definition from the same route.
    const full = registryFixture({
      name: 'Corp maven',
      family: 'maven',
      url: 'https://nexus.example.com/repository/maven-public/',
      mode: 'additional',
      auth: { kind: 'basic', username: 'reader', secretSet: true },
      sandboxWarning: { host: 'nexus.example.com', message: 'Allow nexus.example.com first.' },
    });
    listForEnvironment.mockResolvedValue({ registries: [full] });
    const { container } = render(<EnvironmentRegistriesLine environmentId="java" />);

    await screen.findByTestId('environment-registries-line');
    expect(container).toHaveTextContent(/^Package registries: Corp maven \(Maven\)$/);
    expect(container).not.toHaveTextContent(/nexus\.example\.com|reader|Additional|Verified/);
    expect(container.querySelectorAll('a, button, input')).toHaveLength(0);
  });

  it('shows nothing when the environment selects no registry', async () => {
    listForEnvironment.mockResolvedValue({ registries: [] });
    const { container } = render(<EnvironmentRegistriesLine environmentId="standard" />);

    await waitFor(() => expect(listForEnvironment).toHaveBeenCalledWith('standard'));
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing, and no error, when the read fails or answers something else', async () => {
    listForEnvironment.mockRejectedValueOnce(new Error('Environment is not published'));
    const { container, rerender } = render(<EnvironmentRegistriesLine environmentId="retired" />);
    await waitFor(() => expect(listForEnvironment).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();

    listForEnvironment.mockResolvedValueOnce({});
    rerender(<EnvironmentRegistriesLine environmentId="odd" />);
    await waitFor(() => expect(listForEnvironment).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
  });

  it('asks nothing without an environment and drops the old line when it changes', async () => {
    const { container, rerender } = render(<EnvironmentRegistriesLine environmentId={undefined} />);
    expect(listForEnvironment).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();

    listForEnvironment.mockResolvedValueOnce({ registries: [{ name: 'Corp npm', family: 'npm' }] });
    rerender(<EnvironmentRegistriesLine environmentId="node" />);
    await screen.findByTestId('environment-registries-line');

    // The answer for the next environment is still on its way.
    listForEnvironment.mockReturnValueOnce(new Promise(() => {}));
    rerender(<EnvironmentRegistriesLine environmentId="java" />);
    await waitFor(() =>
      expect(screen.queryByTestId('environment-registries-line')).not.toBeInTheDocument(),
    );
    expect(listForEnvironment).toHaveBeenLastCalledWith('java');
  });
});
