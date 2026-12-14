import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useNavigationHeld } from '@/components/UnsavedChangesGuard';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode, RefObject } from 'react';
import { useNavigate, useParams } from 'react-router';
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
import type { MentionJumpOutcome, MentionToast } from './MentionToasts';

// DiscussionProvider — mounted once in AppShell so both the sprint
// pages (entry-point buttons) and the ActivityPanel-hosted thread share the
// same state. The thread is no dialog of its own: it renders inside the right
// ActivityPanel, which is docked beside the page on large screens and a modal
// drawer below them; `onDiscussionOpen` lets the shell pop that panel open. Owns:
//   - the single open thread (one at a time) + lazy get-or-create
//   - the sprint's discussions list incl. per-caller unreadCounts, refreshed
//     on discussion.message / discussion.updated fanout
//   - project members (mention combobox + the caller's role for redaction)
//   - mention toasts (online users, in-app only) with jump-to-thread, which
//     works from any page: it navigates to the thread's intent when needed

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
  /** The mentioned message a toast jump asked to highlight; one-shot. */
  highlightMessageId: string | null;
  clearHighlight: () => void;
  /**
   * Advances on every toast jump that shows a thread, even one already open.
   * Back at 0 once a panel reports the jump as shown: a panel that mounts
   * later then finds no jump left to bring forward.
   */
  jumpSeq: number;
  /** For the panel that brought the thread of a jump forward. */
  jumpShown: () => void;
}

const DiscussionContext = createContext<DiscussionContextValue | null>(null);

/**
 * Null-safe accessor: components like ArtifactCard render their Discuss
 * affordance only when a provider is mounted.
 */
export function useDiscussions(): DiscussionContextValue | null {
  return useContext(DiscussionContext);
}

// A thread belongs to one sprint or intent; sub-pages of an intent share it.
const rootKeyOf = (scope: DiscussionScope | null): string => {
  if (!scope) return '';
  return scope.kind === 'sprint' ? `sprint:${scope.sprintId}` : `intent:${scope.intentId}`;
};

// Realtime payloads are untyped: keep a field only when it is a usable string.
const textField = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

/** A mention jump that found its thread and waits for the thread's route. */
export interface PendingMentionJump {
  token: number;
  rootKey: string;
  discussion: Discussion;
  messageId: string;
  resolve: (outcome: MentionJumpOutcome) => void;
}

/** What opened a thread: an entry point of the page, or a mention jump. */
export type DiscussionOpenCause = 'open' | 'jump';

// Trailing-debounce window for fanout-triggered list refreshes (see below).
const RELOAD_DEBOUNCE_MS = 600;

export function DiscussionProvider({
  children,
  onDiscussionOpen,
  onOpenChange,
  pendingJump,
}: {
  children: ReactNode;
  /** Called whenever a thread opens — the shell uses it to show the activity panel. */
  onDiscussionOpen?: (cause: DiscussionOpenCause) => void;
  /** Keeps discussion-only layouts hidden when the thread closes or its scope changes. */
  onOpenChange?: (open: boolean) => void;
  /**
   * Where a mention jump waits for its route. The shell passes its own:
   * entering a space remounts this provider, and a jump kept in here would end
   * on the intent page without its thread.
   */
  pendingJump?: RefObject<PendingMentionJump | null>;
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
  const rootKey = rootKeyOf(scope);
  const navigate = useNavigate();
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
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);
  const clearHighlight = useCallback(() => setHighlightMessageId(null), []);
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

  // The open thread is not reset here: leaving its route closes it while
  // rendering (see below), and a reset on mount would close the thread a
  // mention jump opens in a provider that has just mounted.
  useEffect(() => {
    activeScope.current = scope;
    setDiscussions([]);
    reloadDiscussions();
    return () => {
      activeScope.current = null;
      latestOpen.current += 1;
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
      // Expiry is owned by the toast, so it can stop once a jump starts.
      setToasts((prev) => [
        ...prev.slice(-2),
        {
          id,
          discussionId: textField(data.discussionId) ?? '',
          messageId: textField(data.messageId) ?? '',
          byName: data.byName || 'Someone',
          excerpt: data.excerpt || '',
          scopeRootId: textField(data.sprintId) ?? '',
          projectId: textField(data.projectId),
          intentId: textField(data.intentId),
        },
      ]);
    });
    return unsub;
  }, []);

  // ── Thread open/close ──
  const showThread = useCallback(
    async (title: string, load: () => Promise<Discussion>) => {
      const request = ++latestOpen.current;
      setOpen(true);
      setLoading(true);
      setError(null);
      setDiscussion(null);
      setHighlightMessageId(null);
      setPendingTitle(title);
      onDiscussionOpen?.('open');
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
    setHighlightMessageId(null);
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

  // A thread is only ever shown on the route of its own sprint or intent:
  // leaving that route, or moving to another one, closes it. Reset while
  // rendering (not in an effect) so the new route never paints the old thread.
  const [threadRootKey, setThreadRootKey] = useState(rootKey);
  if (threadRootKey !== rootKey) {
    setThreadRootKey(rootKey);
    setOpen(false);
    setDiscussion(null);
    setError(null);
    setHighlightMessageId(null);
  }

  // ── Jump to thread from a mention toast ──
  // Read after an await, where the callback's own closure is stale.
  const rootKeyRef = useRef(rootKey);
  rootKeyRef.current = rootKey;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const jumpTokenRef = useRef(0);
  const jumpToastIdRef = useRef<string | null>(null);
  const ownPendingJump = useRef<PendingMentionJump | null>(null);
  const pendingJumpRef = pendingJump ?? ownPendingJump;
  const [jumpTick, setJumpTick] = useState(0);
  const [jumpSeq, setJumpSeq] = useState(0);
  const jumpShown = useCallback(() => setJumpSeq(0), []);

  // Entering or leaving a space unmounts this provider, and its notifications
  // go with it. A lookup still on its way then ends like one whose
  // notification was dismissed: left alone, it would take the user to its
  // thread later, also in place of a jump they started since.
  useEffect(
    () => () => {
      jumpTokenRef.current += 1;
    },
    [],
  );

  const jumpToMention = useCallback(
    async (toast: MentionToast): Promise<MentionJumpOutcome> => {
      // The last click wins: an earlier jump still waiting is told it lost.
      const token = ++jumpTokenRef.current;
      jumpToastIdRef.current = toast.id;
      pendingJumpRef.current?.resolve('cancelled');
      pendingJumpRef.current = null;

      const located = !!toast.projectId && !!toast.intentId;
      const current = scopeRef.current;
      let target: DiscussionScope | null = null;
      if (located) {
        target = { kind: 'intent', projectId: toast.projectId!, intentId: toast.intentId! };
      } else if (current && toast.scopeRootId) {
        // No location (sprint thread, older backend): only openable from the
        // page of the sprint or intent the thread belongs to.
        const currentRootId = current.kind === 'sprint' ? current.sprintId : current.intentId;
        if (currentRootId === toast.scopeRootId) target = current;
      }
      if (!target || !toast.discussionId) return 'failed';
      const targetKey = rootKeyOf(target);

      // Authorized lookup BEFORE any route change: a non-member, a missing
      // intent or a deleted thread leaves the user where they are.
      let found: Discussion | undefined;
      try {
        found = (await discussionsService.list(target)).find((d) => d.id === toast.discussionId);
      } catch (err) {
        console.error('Failed to open the mentioned thread:', err);
        return 'failed';
      }
      if (!found) return 'failed';
      if (token !== jumpTokenRef.current) return 'cancelled';

      let route: string | null = null;
      if (rootKeyRef.current !== targetKey) {
        if (target.kind !== 'intent' || !located) return 'failed';
        route = `/space/${encodeURIComponent(target.projectId)}/intent/${encodeURIComponent(target.intentId)}`;
      }
      const discussionToOpen = found;
      return new Promise<MentionJumpOutcome>((resolve) => {
        // Recorded before the route changes: the provider that completes the
        // jump may be a new one.
        pendingJumpRef.current = {
          token,
          rootKey: targetKey,
          discussion: discussionToOpen,
          messageId: toast.messageId,
          resolve,
        };
        if (route) navigate(route);
        setJumpTick((tick) => tick + 1);
      });
    },
    [navigate, pendingJumpRef],
  );

  // Dismissing a notification calls off the jump it started: a lookup still
  // on its way then changes nothing, instead of moving the user to another
  // page after they closed the notification.
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    if (jumpToastIdRef.current === id) jumpTokenRef.current++;
  }, []);

  // The unsaved-changes dialog can hold a jump's route change back. When the
  // user keeps editing, that route never comes: the jump ends here. Left
  // waiting, it would keep its notification busy for good and open the thread
  // on a later, unrelated visit to that intent.
  const navigationHeld = useNavigationHeld();
  const wasNavigationHeld = useRef(false);
  useEffect(() => {
    const released = wasNavigationHeld.current && !navigationHeld;
    wasNavigationHeld.current = navigationHeld;
    const pending = pendingJumpRef.current;
    if (!released || !pending || pending.rootKey === rootKey) return;
    pendingJumpRef.current = null;
    pending.resolve('cancelled');
  }, [navigationHeld, rootKey, pendingJumpRef]);

  // Completes a jump once the route belongs to the thread's sprint or intent,
  // so its thread is never shown on another intent's route.
  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || pending.rootKey !== rootKey) return;
    if (discussion && discussion.id !== pending.discussion.id) {
      // Another thread is open: close it first so the panel starts the new
      // one from a clean state; the next commit opens it.
      setDiscussion(null);
      return;
    }
    pendingJumpRef.current = null;
    // An open still loading must not replace this thread when it answers.
    latestOpen.current++;
    setOpen(true);
    setLoading(false);
    setError(null);
    setPendingTitle('');
    setDiscussion(pending.discussion);
    setHighlightMessageId(pending.messageId || null);
    // The thread may already be open behind another activity-panel tab, where
    // none of the state above changes: this is what brings it forward.
    setJumpSeq((seq) => seq + 1);
    onDiscussionOpen?.('jump');
    pending.resolve('opened');
  }, [rootKey, discussion, jumpTick, onDiscussionOpen, pendingJumpRef]);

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
      highlightMessageId,
      clearHighlight,
      jumpSeq,
      jumpShown,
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
      highlightMessageId,
      clearHighlight,
      jumpSeq,
      jumpShown,
    ],
  );

  return (
    <DiscussionContext.Provider value={value}>
      {children}
      <MentionToasts toasts={toasts} onOpen={jumpToMention} onDismiss={dismissToast} />
    </DiscussionContext.Provider>
  );
}
