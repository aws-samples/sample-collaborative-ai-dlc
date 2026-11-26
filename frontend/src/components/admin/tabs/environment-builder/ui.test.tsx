import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { FindingsPreview } from './ui';

const finding = (id: string, severity: string) => ({
  id,
  severity,
  packageName: 'glibc',
  packageVersion: '2.41',
  uri: null,
});

describe('FindingsPreview', () => {
  it('lists findings in the same order as Details and evidence', () => {
    // Stored before the API ordered IDs by number.
    render(
      <FindingsPreview
        max={3}
        findings={[
          finding('CVE-2026-9', 'LOW'),
          finding('CVE-2026-58055', 'HIGH'),
          finding('CVE-2026-6238', 'HIGH'),
          finding('CVE-2026-1', 'CRITICAL'),
        ]}
      />,
    );
    const list = screen.getByRole('list', { name: 'Package findings' });
    expect(
      within(list)
        .getAllByText(/^CVE-2026-/)
        .map((node) => node.textContent),
    ).toEqual(['CVE-2026-1', 'CVE-2026-6238', 'CVE-2026-58055']);
  });
});
