import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';

describe('DialogContent', () => {
  it('is announced as modal and offers a 24 px close control', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Rename space</DialogTitle>
          <DialogDescription>Pick a new name.</DialogDescription>
        </DialogContent>
      </Dialog>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Rename space' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    const close = screen.getByRole('button', { name: 'Close' });
    expect(close).toHaveClass('h-6', 'w-6', 'inline-flex');
    await user.click(close);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // Tailwind v4 centres with the `translate` property and tailwindcss-animate slides with
  // `transform`, so the two add up: a slide on the centred content starts it far off centre.
  it('fades and zooms in place instead of sliding in from the top left', () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Rename space</DialogTitle>
          <DialogDescription>Pick a new name.</DialogDescription>
        </DialogContent>
      </Dialog>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Rename space' });
    expect(dialog).toHaveClass('translate-x-[-50%]', 'translate-y-[-50%]');
    expect(dialog).toHaveClass('data-[state=open]:fade-in-0', 'data-[state=open]:zoom-in-95');
    expect(dialog.className).not.toMatch(/slide-(in-from|out-to)-/);
  });
});
