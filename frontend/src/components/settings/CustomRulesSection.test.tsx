import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { CustomRulesSection } from './CustomRulesSection';

const props = {
  onPresign: vi.fn(),
  onCommit: vi.fn().mockResolvedValue({ saved: true }),
  onRefresh: vi.fn().mockResolvedValue(undefined),
  description: 'Rules for this space.',
};

describe('CustomRulesSection', () => {
  it('shows the upload action and the limits', () => {
    render(<CustomRulesSection docs={[]} canEdit {...props} />);
    expect(screen.getByRole('button', { name: 'Upload file' })).toBeInTheDocument();
    expect(screen.getByText(/Maximum 20 documents, 100 KB each/)).toBeInTheDocument();
    expect(screen.getByText(/No custom rules yet/)).toBeInTheDocument();
  });

  it('names the file and the consequence before deleting', async () => {
    const user = userEvent.setup();
    render(
      <CustomRulesSection
        docs={[
          {
            filename: 'style.md',
            s3Key: 'rules/style.md',
            downloadUrl: 'https://example.test/style.md',
          },
        ]}
        canEdit
        {...props}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Delete style.md' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('style.md');
    expect(dialog).toHaveTextContent(/removed from the agent context/);
    await user.click(screen.getByRole('button', { name: 'Delete file' }));
    expect(props.onCommit).toHaveBeenCalledWith([]);
  });

  it('shows members the list without any action', () => {
    render(
      <CustomRulesSection
        docs={[{ filename: 'style.md', s3Key: 'rules/style.md' }]}
        canEdit={false}
        {...props}
      />,
    );
    expect(screen.getByText('style.md')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
