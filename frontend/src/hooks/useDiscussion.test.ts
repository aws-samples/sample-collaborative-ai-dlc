import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import * as Y from 'yjs';
import { discussionsService } from '../services/discussions';
import { realtimeService } from '../services/realtime';
import type { DiscussionMessage, DiscussionScope } from '../services/discussions';
import { useDiscussion } from './useDiscussion';

const collaboration = vi.hoisted(() => ({ doc: null as Y.Doc | null }));

vi.mock('./useYjsDocument', () => ({
  useYjsDocument: () => ({
    doc: collaboration.doc,
    synced: false,
    awareness: null,
    remoteUsers: new Map(),
  }),
}));

vi.mock('../services/realtime', () => ({
  realtimeService: { on: vi.fn(() => vi.fn()) },
}));

vi.mock('../services/discussions', () => ({
  discussionsService: { postMessage: vi.fn(), assist: vi.fn(), listMessages: vi.fn() },
}));

const scope: DiscussionScope = { kind: 'intent', projectId: 'p1', intentId: 'i1' };
const question = '@quorum check the risks';
const persisted: DiscussionMessage = {
  id: 'dm-persisted',
  content: question,
  authorId: 'u1',
  authorName: 'Alice',
  authorType: 'user',
  mentions: [],
  createdAt: '2026-11-05T10:00:00.000Z',
  updatedAt: '2026-11-05T10:00:00.000Z',
  discussionId: 'd1',
  sprintId: 'i1',
};

const renderDiscussion = () =>
  renderHook(
    ({ discussionId }) =>
      useDiscussion({
        scope,
        discussionId,
        open: true,
        user: { id: 'u1', name: 'Alice' },
      }),
    { initialProps: { discussionId: 'd1' } },
  );

beforeEach(() => {
  vi.resetAllMocks();
  collaboration.doc = new Y.Doc();
  vi.mocked(discussionsService.assist).mockImplementation(async (_scope, discussionId, input) => ({
    requestId: input.requestId,
    message: {
      ...persisted,
      id: 'reply-1',
      discussionId,
      requestId: input.requestId,
      content: 'The risks are…',
      authorType: 'agent',
    },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  collaboration.doc?.destroy();
});

describe('useDiscussion Quorum questions', () => {
  it('hydrates an oversized realtime message by identity, independently of the current cursor', async () => {
    const message = { ...persisted, content: 'Files shared', id: 'dm-large-message' };
    vi.mocked(discussionsService.listMessages).mockResolvedValue({
      messages: [message],
      hasMore: false,
    });
    const { result } = renderDiscussion();
    const callback = vi
      .mocked(realtimeService.on)
      .mock.calls.find(([type]) => type === 'discussion.message')![1];
    await act(async () => {
      callback({ discussionId: 'd1', messageId: message.id, refresh: true });
    });
    expect(discussionsService.listMessages).toHaveBeenCalledWith(scope, 'd1', {
      messageId: message.id,
    });
    expect(result.current.messages).toContainEqual(message);
  });
  it('applies an unseen message redaction before a delayed hydration can restore its text or files', async () => {
    const message: DiscussionMessage = {
      ...persisted,
      attachments: [
        {
          kind: 'file',
          attachmentId: 'file-1',
          versionId: 'version-1',
          filename: 'private.pdf',
          mimeType: 'application/pdf',
          size: 4,
        },
      ],
    };
    let finishHydration!: (page: { messages: DiscussionMessage[]; hasMore: boolean }) => void;
    vi.mocked(discussionsService.listMessages).mockReturnValue(
      new Promise((resolve) => {
        finishHydration = resolve;
      }),
    );
    const { result } = renderDiscussion();
    const receiveMessage = vi
      .mocked(realtimeService.on)
      .mock.calls.find(([type]) => type === 'discussion.message')![1];
    const receiveRedaction = vi
      .mocked(realtimeService.on)
      .mock.calls.find(([type]) => type === 'discussion.message.redacted')![1];

    act(() => {
      receiveMessage({ discussionId: 'd1', messageId: message.id, refresh: true });
      receiveRedaction({
        discussionId: 'd1',
        messageId: message.id,
        content: '[redacted by Owner]',
        redactedBy: 'Owner',
        updatedAt: '2026-11-05T10:01:00.000Z',
      });
    });
    expect(result.current.messages).toEqual([]);

    await act(async () => {
      finishHydration({ messages: [message], hasMore: false });
    });
    const redacted = {
      ...message,
      content: '[redacted by Owner]',
      redacted: true,
      redactedByName: 'Owner',
      updatedAt: '2026-11-05T10:01:00.000Z',
      attachments: [],
    };
    expect(result.current.messages).toEqual([redacted]);
    expect(collaboration.doc!.getMap('messages').get(message.id)).toEqual(redacted);
    expect(result.current.pending).toEqual([]);

    act(() => receiveMessage({ discussionId: 'd1', message }));
    expect(result.current.messages).toEqual([redacted]);
  });
  it('ignores redactions from another discussion while hydrating a message', () => {
    const { result } = renderDiscussion();
    const receiveRedaction = vi
      .mocked(realtimeService.on)
      .mock.calls.find(([type]) => type === 'discussion.message.redacted')![1];
    act(() => {
      receiveRedaction({
        discussionId: 'd2',
        messageId: persisted.id,
        content: '[redacted by Owner]',
        redactedBy: 'Owner',
        updatedAt: '2026-11-05T10:01:00.000Z',
      });
      result.current.applyMessages([persisted]);
    });
    expect(result.current.messages).toEqual([persisted]);
  });
  it('isolates recovered asks when switching directly between open discussions', async () => {
    const firstDoc = collaboration.doc!;
    firstDoc.getMap<DiscussionMessage>('messages').set(persisted.id, persisted);
    const { result, rerender } = renderDiscussion();
    expect(result.current.pending[0].id).toBe(persisted.id);

    const secondQuestion: DiscussionMessage = {
      ...persisted,
      id: 'dm-second-question',
      discussionId: 'd2',
      content: '@quorum explain the design',
    };
    collaboration.doc = new Y.Doc();
    collaboration.doc.getMap<DiscussionMessage>('messages').set(secondQuestion.id, secondQuestion);
    rerender({ discussionId: 'd2' });

    expect(result.current.pending).toEqual([
      expect.objectContaining({ id: secondQuestion.id, content: secondQuestion.content }),
    ]);
    await act(async () => {
      await result.current.retryMessage(persisted.id);
    });
    expect(discussionsService.postMessage).not.toHaveBeenCalled();
    expect(discussionsService.assist).not.toHaveBeenCalled();

    vi.mocked(discussionsService.postMessage).mockResolvedValue(secondQuestion);
    await act(async () => {
      await result.current.retryMessage(secondQuestion.id);
    });
    expect(discussionsService.postMessage).toHaveBeenCalledWith(
      scope,
      'd2',
      expect.objectContaining({ id: secondQuestion.id, content: secondQuestion.content }),
    );
    expect(discussionsService.assist).toHaveBeenCalledWith(
      scope,
      'd2',
      expect.objectContaining({ instructions: 'explain the design' }),
    );
    firstDoc.destroy();
  });

  it('does not restore a retired discussion ask when its in-flight send fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail!: (error: Error) => void;
    vi.mocked(discussionsService.postMessage).mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const firstDoc = collaboration.doc!;
    const { result, rerender } = renderDiscussion();
    let sending!: Promise<void>;
    act(() => {
      sending = result.current.sendMessage(question);
    });
    const firstMessageId = result.current.pending[0].id;

    collaboration.doc = new Y.Doc();
    rerender({ discussionId: 'd2' });
    expect(result.current.pending).toEqual([]);

    await act(async () => {
      fail(new Error('offline'));
      await sending;
      await result.current.retryMessage(firstMessageId);
    });
    expect(result.current.pending).toEqual([]);
    expect(discussionsService.postMessage).toHaveBeenCalledTimes(1);
    expect(discussionsService.assist).not.toHaveBeenCalled();
    firstDoc.destroy();
  });

  it('waits for persistence before requesting Quorum and retains both messages', async () => {
    let save!: (message: DiscussionMessage) => void;
    vi.mocked(discussionsService.postMessage).mockReturnValue(
      new Promise((resolve) => {
        save = resolve;
      }),
    );
    const { result } = renderDiscussion();
    let sending!: Promise<void>;

    act(() => {
      sending = result.current.sendMessage(question, []);
    });

    expect(discussionsService.postMessage).toHaveBeenCalledWith(
      scope,
      'd1',
      expect.objectContaining({ content: question }),
    );
    expect(discussionsService.assist).not.toHaveBeenCalled();
    expect(result.current.pending).toEqual([
      expect.objectContaining({ content: question, status: 'sending' }),
    ]);

    await act(async () => {
      const id = vi.mocked(discussionsService.postMessage).mock.calls[0][2].id;
      save({ ...persisted, id });
      await sending;
    });

    expect(discussionsService.assist).toHaveBeenCalledWith(
      scope,
      'd1',
      expect.objectContaining({ command: 'ask', instructions: 'check the risks' }),
    );
    expect(result.current.messages.map((m) => m.content)).toEqual([question, 'The risks are…']);
    expect(result.current.pending).toEqual([]);
  });

  it('does not start Quorum after a failed save and starts it after retrying the same message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(discussionsService.postMessage)
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async (_scope, _discussionId, input) => ({
        ...persisted,
        id: input.id,
      }));
    const { result } = renderDiscussion();

    await act(async () => {
      await result.current.sendMessage(question, ['u2']);
    });

    expect(discussionsService.assist).not.toHaveBeenCalled();
    expect(result.current.pending).toEqual([
      expect.objectContaining({ content: question, status: 'failed' }),
    ]);
    const id = result.current.pending[0].id;

    await act(async () => {
      await result.current.retryMessage(id);
    });

    expect(vi.mocked(discussionsService.postMessage).mock.calls.map((call) => call[2].id)).toEqual([
      id,
      id,
    ]);
    expect(vi.mocked(discussionsService.postMessage).mock.calls[1][2]).toEqual(
      vi.mocked(discussionsService.postMessage).mock.calls[0][2],
    );
    expect(discussionsService.assist).toHaveBeenCalledTimes(1);
    expect(discussionsService.assist).toHaveBeenCalledWith(
      scope,
      'd1',
      expect.objectContaining({ instructions: 'check the risks' }),
    );
    expect(result.current.pending).toEqual([]);
    expect(result.current.messages[0].content).toBe(question);
  });

  it('retains a failed assist submission and retries with the same request ID', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(discussionsService.postMessage).mockImplementation(async (_scope, _id, input) => ({
      ...persisted,
      ...input,
    }));
    vi.mocked(discussionsService.assist).mockRejectedValueOnce(new Error('unavailable'));
    const { result } = renderDiscussion();

    await act(async () => {
      await result.current.sendMessage(question, ['u2']);
    });

    expect(result.current.messages[0].content).toBe(question);
    expect(result.current.pending).toEqual([
      expect.objectContaining({ status: 'failed', mentions: ['u2'] }),
    ]);
    const id = result.current.pending[0].id;

    await act(async () => {
      await result.current.retryMessage(id);
    });

    const calls = vi.mocked(discussionsService.assist).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][2]).toEqual(calls[0][2]);
    expect(calls[0][2].requestId).toBe(`assist-${id}`);
    expect(result.current.pending).toEqual([]);
    expect(result.current.messages.filter((m) => m.authorType === 'user')).toHaveLength(1);
  });

  it('retains an ask after its broadcast arrives but the message POST response is lost', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(discussionsService.postMessage)
      .mockImplementationOnce(async (_scope, _id, input) => {
        collaboration.doc!.getMap<DiscussionMessage>('messages').set(input.id, {
          ...persisted,
          ...input,
        });
        throw new Error('response lost');
      })
      .mockImplementationOnce(async (_scope, _id, input) => ({ ...persisted, ...input }));
    const { result } = renderDiscussion();

    await act(async () => {
      await result.current.sendMessage(question, ['u2']);
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.pending[0].status).toBe('failed');
    expect(discussionsService.assist).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.retryMessage(result.current.pending[0].id);
    });

    const calls = vi.mocked(discussionsService.postMessage).mock.calls;
    expect(calls[1][2]).toEqual(calls[0][2]);
    expect(calls[1][2].mentions).toEqual(['u2']);
    expect(result.current.pending).toEqual([]);
    expect(discussionsService.assist).toHaveBeenCalledTimes(1);
  });

  it('recovers unanswered persisted asks after reopening, scoped to the current author', async () => {
    collaboration.doc!.getMap<DiscussionMessage>('messages').set(persisted.id, {
      ...persisted,
      mentions: ['u2'],
    });
    collaboration.doc!.getMap<DiscussionMessage>('messages').set('other-question', {
      ...persisted,
      id: 'other-question',
      authorId: 'u2',
    });
    vi.mocked(discussionsService.postMessage).mockImplementation(async (_scope, _id, input) => ({
      ...persisted,
      ...input,
    }));
    const { result } = renderDiscussion();

    expect(result.current.pending).toEqual([
      expect.objectContaining({ id: persisted.id, status: 'failed', mentions: ['u2'] }),
    ]);

    await act(async () => {
      await result.current.retryMessage(persisted.id);
    });

    expect(discussionsService.assist).toHaveBeenCalledWith(
      scope,
      'd1',
      expect.objectContaining({
        requestId: `assist-${persisted.id}`,
        instructions: 'check the risks',
      }),
    );
    expect(result.current.pending).toEqual([]);
  });

  it('does not recover an ask with an existing assist after its submission response is lost', () => {
    collaboration.doc!.getMap<DiscussionMessage>('messages').set(persisted.id, persisted);
    collaboration.doc!.getMap<DiscussionMessage>('messages').set('reply', {
      ...persisted,
      id: 'reply',
      authorType: 'agent',
      requestId: `assist-${persisted.id}`,
      assistStatus: 'running',
    });

    const { result } = renderDiscussion();

    expect(result.current.pending).toEqual([]);
    expect(discussionsService.assist).not.toHaveBeenCalled();
  });

  it('does not request assist for ordinary messages', async () => {
    vi.mocked(discussionsService.postMessage).mockResolvedValue(persisted);
    const { result } = renderDiscussion();

    await act(async () => {
      await result.current.sendMessage('Hello', []);
    });

    expect(discussionsService.assist).not.toHaveBeenCalled();
  });

  it('requests assist even when @quorum has no additional instructions', async () => {
    vi.mocked(discussionsService.postMessage).mockResolvedValue(persisted);
    const { result } = renderDiscussion();

    await act(async () => {
      await result.current.sendMessage('@quorum', []);
    });

    expect(discussionsService.assist).toHaveBeenCalledWith(
      scope,
      'd1',
      expect.objectContaining({ command: 'ask', instructions: '' }),
    );
  });
});
