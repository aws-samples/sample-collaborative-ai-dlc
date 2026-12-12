import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { useParams } from 'react-router';
import { discussionsService } from '@/services/discussions';
import type {
  Discussion,
  DiscussionEntityType,
  DiscussionScope,
  OpenDiscussionArgs,
} from '@/services/discussions';
import { projectsService } from '@/services/projects';
import type { AgentCli, Member } from '@/services/projects';
import { realtimeService } from '@/services/realtime';
import { useAuth } from '@/contexts/AuthContext';
import { MentionToasts } from './MentionToasts';
import type { MentionToast } from './MentionToasts';

// DiscussionProvider — mounted once in AppShell so both the sprint
// pages (entry-point buttons) and the ActivityPanel-hosted thread share the
// same state. The thread is no dialog of its own: it renders inside the right
// ActivityPanel, which is docked beside the page on large screens and a modal
// drawer below them; `onDiscussionOpen` lets the shell pop that panel open. Owns:
//   - the single open thread (one at a time) + lazy get-or-create
//   - the sprint's discussions list incl. per-caller unreadCounts, refreshed
//     on discussion.message / discussion.updated fanout
//   - project members (mention combobox + the caller's role for redaction)
//   - mention toasts (online users, in-app only) with jump-to-thread

export type { OpenDiscussionArgs } from '@/services/discussions';

const matchesAnchor = (
  thread: Discussion,
  { entityType, entityId, questionIndex }: OpenDiscussionArgs,
) =>
  thread.entityType === entityType &&
  (entityId === undefined || thread.entityId === entityId) &&
  thread.questionIndex === questionIndex;

interface DiscussionContextValue {
  /** The active discussion scope (sprint or intent), or null off a scoped route. */
  scope: DiscussionScope | null;
  openDiscussion: (args: OpenDiscussionArgs) => void;
  openDiscussionById: (discussionId: string) => void;
  close: () => void;
  activeDiscussion: Discussion | null;
  /** Replace the active thread after a status change (resolve/reopen). */
  setActiveDiscussion: (d: Discussion) => void;
  /** True while a thread is open in the activity panel (incl. while loading). */
  isOpen: boolean;
  loading: boolean;
  error: string | null;
  /** Display fallback while the thread loads. */
  fallbackTitle: string;
  discussions: Discussion[];
  reloadDiscussions: () => Promise<void>;
  /** Per-entity unread lookup for badges. */
  unreadFor: (
    entityType: DiscussionEntityType,
    entityId?: string,
    questionIndex?: number,
  ) => number;
  /** Per-entity thread lookup (ongoing-discussion indicator). */
  discussionFor: (
    entityType: DiscussionEntityType,
    entityId?: string,
    questionIndex?: number,
  ) => Discussion | null;
  members: Member[];
  /** The caller's project role (redact is owner only). */
  role: Member['role'] | null;
  /** Explicit CLI selected on the DRAFT compose page for Quorum assists. */
  assistAgentCli: AgentCli | null;
  setAssistAgentCli: (cli: AgentCli | null) => void;
}

const DiscussionContext = createContext<DiscussionContextValue | null>(null);

/**
 * Null-safe accessor: components like ArtifactCard render their Discuss
 * affordance only when a provider is mounted.
 */
export function useDiscussions(): DiscussionContextValue | null {
  return useContext(DiscussionContext);
}

const TOAST_TTL_MS = 8000;
// Trailing-debounce window for fanout-triggered list refreshes (see below).
const RELOAD_DEBOUNCE_MS = 600;

export function DiscussionProvider({
  children,
  onDiscussionOpen,
  onOpenChange,
}: {
  children: ReactNode;
  /** Called whenever a thread opens — the shell uses it to show the activity panel. */
  onDiscussionOpen?: () => void;
  /** Keeps discussion-only layouts hidden when the thread closes or its scope changes. */
  onOpenChange?: (open: boolean) => void;
}) {
  const {
    sprintId = '',
    projectId = '',
    intentId = '',
  } = useParams<{
    sprintId: string;
    projectId: string;
    intentId: string;
  }>();
  // Derive the discussion scope from the route: sprint pages carry sprintId;
  // the intent page carries projectId + intentId.
  const scope = useMemo<DiscussionScope | null>(() => {
    if (sprintId) return { kind: 'sprint', sprintId };
    if (intentId && projectId) return { kind: 'intent', projectId, intentId };
    return null;
  }, [sprintId, intentId, projectId]);
  const { user } = useAuth();
  const { readOnly } = useSpacePermissions();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discussion, setDiscussion] = useState<Discussion | null>(null);
  const [pendingTitle, setPendingTitle] = useState('');
  const [discussions, setDiscussions] = useState<Discussion[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [toasts, setToasts] = useState<MentionToast[]>([]);
  const [assistAgentCli, setAssistAgentCli] = useState<AgentCli | null>(null);
  const activeScope = useRef(scope);
  const latestOpen = useRef(0);
  const latestList = useRef(0);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(() => {
    setAssistAgentCli(null);
  }, [projectId, intentId]);

  // ── Discussions list (badges + ActivityPanel tab) ──
  const loadList = useCallback(async () => {
    if (!scope || activeScope.current !== scope) return [];
    const request = ++latestList.current;
    const rows = await discussionsService.list(scope);
    if (activeScope.current === scope && request === latestList.current) setDiscussions(rows);
    return rows;
  }, [scope]);

  const reloadDiscussions = useCallback(async () => {
    try {
      await loadList();
    } catch {
      /* non-member or transient — badges just stay empty */
    }
  }, [loadList]);

  useEffect(() => {
    activeScope.current = scope;
    setOpen(false);
    setDiscussion(null);
    setDiscussions([]);
    reloadDiscussions();
    return () => {
      activeScope.current = null;
      latestOpen.current++;
    };
  }, [scope, reloadDiscussions]);

  // Coalesce bursts of fan-out events into a single list query. A sprint-wide
  // message broadcasts to every connected member, and each would otherwise
  // fire its own GET /discussions (a non-trivial Neptune traversal): N members
  // chatting in parallel turn one message into N list queries, multiplied
  // across concurrent sprints. Trailing debounce collapses rapid chatter into
  // one refresh per window (lower the delay if it feels laggy).
  const reloadTimerRef = useRef<number | null>(null);
  const scheduleReload = useCallback(() => {
    if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = window.setTimeout(() => {
      reloadTimerRef.current = null;
      reloadDiscussions();
    }, RELOAD_DEBOUNCE_MS);
  }, [reloadDiscussions]);

  // Refresh on server fanout — covers other users' messages, resolves and
  // redactions. Debounced so a burst of messages costs one list query.
  useEffect(() => {
    if (!scope) return;
    const unsubs = [
      realtimeService.on('discussion.message', () => scheduleReload()),
      realtimeService.on('discussion.updated', () => scheduleReload()),
    ];
    return () => {
      unsubs.forEach((u) => u());
      if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
    };
  }, [scope, scheduleReload]);

  // ── Project members (mention combobox + caller role) ──
  useEffect(() => {
    if (!projectId) {
      setMembers([]);
      return;
    }
    projectsService
      .listMembers(projectId)
      .then(setMembers)
      .catch(() => setMembers([]));
  }, [projectId]);

  const role = useMemo(
    () => members.find((m) => m.userId === user?.userId)?.role ?? null,
    [members, user?.userId],
  );

  // ── Mention toasts ──
  useEffect(() => {
    const unsub = realtimeService.on('notification', (data) => {
      if (data.type !== 'discussion.mention') return;
      const id = `${data.messageId}-${Date.now()}`;
      setToasts((prev) => [
        ...prev.slice(-2),
        {
          id,
          discussionId: data.discussionId,
          byName: data.byName || 'Someone',
          excerpt: data.excerpt || '',
        },
      ]);
      setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), TOAST_TTL_MS);
    });
    return unsub;
  }, []);

  const dismissToast = useCallback(
    (id: string) => setToasts((prev) => prev.filter((t) => t.id !== id)),
    [],
  );

  // ── Thread open/close ──
  const showThread = useCallback(
    async (title: string, load: () => Promise<Discussion>) => {
      const request = ++latestOpen.current;
      setOpen(true);
      setLoading(true);
      setError(null);
      setDiscussion(null);
      setPendingTitle(title);
      onDiscussionOpen?.();
      try {
        const thread = await load();
        if (request === latestOpen.current) setDiscussion(thread);
      } catch (err) {
        if (request === latestOpen.current) {
          setError(err instanceof Error ? err.message : 'Failed to open discussion');
        }
      } finally {
        if (request === latestOpen.current) setLoading(false);
      }
    },
    [onDiscussionOpen],
  );

  const openDiscussion = useCallback(
    (args: OpenDiscussionArgs) => {
      if (!scope) return;
      return showThread(args.entityTitle || '', async () => {
        if (readOnly || scope.kind === 'sprint') {
          const all = await loadList();
          const existing = all.find((d) => matchesAnchor(d, args));
          if (!existing)
            throw new Error('No discussion yet. You have view-only access to this space.');
          return existing;
        }
        const created = await discussionsService.getOrCreate(scope, args);
        void reloadDiscussions();
        return created;
      });
    },
    [scope, showThread, loadList, reloadDiscussions, readOnly],
  );

  const openDiscussionById = useCallback(
    (discussionId: string) => {
      if (!scope) return;
      return showThread('', async () => {
        const known =
          discussions.find((d) => d.id === discussionId) ||
          (await loadList()).find((d) => d.id === discussionId);
        if (!known) throw new Error('Discussion not found');
        return known;
      });
    },
    [scope, discussions, showThread, loadList],
  );

  const close = useCallback(() => {
    latestOpen.current++;
    setOpen(false);
    setDiscussion(null);
    setError(null);
    // Pick up the read-cursor advance the thread made while open.
    reloadDiscussions();
  }, [reloadDiscussions]);

  const setActiveDiscussion = useCallback(
    (d: Discussion) => {
      setDiscussion((current) => (current?.id === d.id ? d : current));
      reloadDiscussions();
    },
    [reloadDiscussions],
  );

  const discussionFor = useCallback(
    (entityType: DiscussionEntityType, entityId?: string, questionIndex?: number) =>
      discussions.find((d) => matchesAnchor(d, { entityType, entityId, questionIndex })) ?? null,
    [discussions],
  );

  const unreadFor = useCallback(
    (entityType: DiscussionEntityType, entityId?: string, questionIndex?: number) =>
      discussionFor(entityType, entityId, questionIndex)?.unreadCount ?? 0,
    [discussionFor],
  );

  const value = useMemo(
    () => ({
      scope,
      openDiscussion,
      openDiscussionById,
      close,
      activeDiscussion: discussion,
      setActiveDiscussion,
      isOpen: open,
      loading,
      error,
      fallbackTitle: pendingTitle,
      discussions,
      reloadDiscussions,
      unreadFor,
      discussionFor,
      members,
      role,
      assistAgentCli,
      setAssistAgentCli,
    }),
    [
      scope,
      openDiscussion,
      openDiscussionById,
      close,
      discussion,
      setActiveDiscussion,
      open,
      loading,
      error,
      pendingTitle,
      discussions,
      reloadDiscussions,
      unreadFor,
      discussionFor,
      members,
      role,
      assistAgentCli,
    ],
  );

  return (
    <DiscussionContext.Provider value={value}>
      {children}
      <MentionToasts toasts={toasts} onOpen={openDiscussionById} onDismiss={dismissToast} />
    </DiscussionContext.Provider>
  );
}
