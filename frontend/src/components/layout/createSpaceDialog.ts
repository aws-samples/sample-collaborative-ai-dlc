import { createContext, useContext } from 'react';

// Shared entry point for the sidebar, dashboard and command palette.
export const CreateSpaceContext = createContext<(() => void) | null>(null);

export function useOpenCreateSpace(): () => void {
  const open = useContext(CreateSpaceContext);
  if (!open) throw new Error('useOpenCreateSpace must be used inside AppShell');
  return open;
}
