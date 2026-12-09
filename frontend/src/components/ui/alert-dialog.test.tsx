import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from './alert-dialog';

function renderDialog(variant?: 'default' | 'destructive') {
  return render(
    <AlertDialog open>
      <AlertDialogContent>
        <AlertDialogTitle>Delete rule?</AlertDialogTitle>
        <AlertDialogDescription>This cannot be undone.</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant={variant}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>,
  );
}

describe('AlertDialogAction', () => {
  it('variant="destructive" applies the destructive styles and leaves initial focus on Cancel', async () => {
    renderDialog('destructive');
    const action = screen.getByRole('button', { name: 'Delete' });
    expect(action).toHaveClass('bg-destructive', 'text-destructive-foreground');
    expect(action).not.toHaveClass('bg-primary');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    });
  });

  it('is announced as modal', () => {
    renderDialog();
    expect(screen.getByRole('alertdialog', { name: 'Delete rule?' })).toHaveAttribute(
      'aria-modal',
      'true',
    );
  });
});

describe('AlertDialogContent', () => {
  // Tailwind v4 centres with the `translate` property and tailwindcss-animate slides with
  // `transform`, so the two add up: a slide on the centred content starts it far off centre.
  it('fades and zooms in place instead of sliding in from the top left', () => {
    renderDialog();
    const dialog = screen.getByRole('alertdialog', { name: 'Delete rule?' });
    expect(dialog).toHaveClass('translate-x-[-50%]', 'translate-y-[-50%]');
    expect(dialog).toHaveClass('data-[state=open]:fade-in-0', 'data-[state=open]:zoom-in-95');
    expect(dialog.className).not.toMatch(/slide-(in-from|out-to)-/);
  });
});
