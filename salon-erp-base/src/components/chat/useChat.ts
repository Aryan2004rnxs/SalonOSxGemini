import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AIServiceError,
  deleteThread as apiDeleteThread,
  getThreadMessages,
  listThreads,
  resolveMessageMedia,
  sendChatMessage,
} from '../../services/aiService';
import type { ChatAttachment } from '../../services/aiService';
import { attachMediaToSession, signedUrl } from '../../services/mediaService';
import type { UploadedMedia } from '../../services/mediaService';
import type { ChatMessage, ChatThread, MessagePart } from './types';

function newId(): string {
  // Available in every PWA-capable browser this app targets.
  return crypto.randomUUID();
}

function errorParts(err: unknown): MessagePart[] {
  let text = 'I could not reach the AI service. Please check your connection and try again.';
  if (err instanceof AIServiceError) {
    if (err.code === 'NOT_AUTHENTICATED') text = 'Your session has expired. Please sign out and sign in again.';
    else if (err.code === 'NOT_CONFIGURED') text = 'The AI copilot is not configured for this environment yet.';
  }
  return [{ type: 'text', text }];
}

export interface UseChat {
  threads: ChatThread[];
  activeThreadId: string | null;
  messages: ChatMessage[];
  isTyping: boolean;
  threadsLoading: boolean;
  messagesLoading: boolean;
  send: (text: string, attachments?: UploadedMedia[]) => Promise<void>;
  selectThread: (id: string) => Promise<void>;
  startNewThread: () => void;
  removeThread: (id: string) => Promise<void>;
}

/** Owns all chat state: thread list, the active thread's messages, and the send loop. */
export function useChat(): UseChat {
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isTyping, setIsTyping] = useState(false);
  const [threadsLoading, setThreadsLoading] = useState(true);
  const [messagesLoading, setMessagesLoading] = useState(false);

  // Mirror the active id in a ref so `send` always reads the current value
  // without being re-created (and without racing setState).
  const activeRef = useRef<string | null>(null);
  activeRef.current = activeThreadId;

  // Synchronous in-flight guard. `isTyping` state can't gate re-entrancy because it's
  // only set after an await (URL signing), so two rapid calls would both pass the
  // state check; this ref flips before any await.
  const sendingRef = useRef(false);

  const refreshThreads = useCallback(async () => {
    try {
      setThreads(await listThreads());
    } catch {
      // Non-fatal: a failed/empty thread list must not block chatting.
    } finally {
      setThreadsLoading(false);
    }
  }, []);

  useEffect(() => { void refreshThreads(); }, [refreshThreads]);

  const selectThread = useCallback(async (id: string) => {
    setActiveThreadId(id);
    setMessagesLoading(true);
    try {
      setMessages(await getThreadMessages(id));
    } catch (err) {
      setMessages([{ id: newId(), role: 'assistant', parts: errorParts(err), createdAt: new Date().toISOString(), error: true }]);
    } finally {
      setMessagesLoading(false);
    }
  }, []);

  const startNewThread = useCallback(() => {
    setActiveThreadId(null);
    setMessages([]);
  }, []);

  const send = useCallback(async (text: string, attachments: UploadedMedia[] = []) => {
    const trimmed = text.trim();
    // A turn is valid with text OR at least one attached image.
    if ((!trimmed && attachments.length === 0) || sendingRef.current) return;
    sendingRef.current = true;

    // Resolve signed URLs so the user's own bubble shows the images it sent.
    // A signing failure must not block the message — we just skip that thumbnail.
    const imageParts: MessagePart[] = (
      await Promise.all(
        attachments.map(async (m): Promise<MessagePart | null> => {
          try {
            return { type: 'image', url: await signedUrl(m.storagePath), kind: 'upload' };
          } catch {
            return null;
          }
        }),
      )
    ).filter((p): p is MessagePart => p !== null);

    const userParts: MessagePart[] = [...imageParts];
    if (trimmed) userParts.push({ type: 'text', text: trimmed });

    const userMessage: ChatMessage = {
      id: newId(),
      role: 'user',
      parts: userParts,
      createdAt: new Date().toISOString(),
    };
    setMessages(prev => [...prev, userMessage]);
    setIsTyping(true);

    const wireAttachments: ChatAttachment[] = attachments.map(m => ({
      media_id: m.mediaId,
      storage_path: m.storagePath,
      mime_type: m.mimeType,
    }));

    try {
      const res = await sendChatMessage({
        sessionId: activeRef.current ?? undefined,
        message: trimmed,
        attachments: wireAttachments,
      });
      const assistantMessage: ChatMessage = await resolveMessageMedia({
        id: newId(),
        role: 'assistant',
        parts: res.parts?.length ? res.parts : [{ type: 'text', text: '(no response)' }],
        createdAt: new Date().toISOString(),
      });
      setMessages(prev => [...prev, assistantMessage]);
      if (!activeRef.current && res.session_id) setActiveThreadId(res.session_id);

      // Bind staged uploads to the (possibly newly-created) thread so history can find them.
      const threadId = activeRef.current ?? res.session_id;
      if (threadId && attachments.length) {
        // Fire-and-forget, but swallow errors: a failed stamp only means history
        // won't re-list these images — it must never surface as a crash.
        void attachMediaToSession(attachments.map(m => m.mediaId), threadId).catch(() => {});
      }
      void refreshThreads();
    } catch (err) {
      setMessages(prev => [
        ...prev,
        { id: newId(), role: 'assistant', parts: errorParts(err), createdAt: new Date().toISOString(), error: true },
      ]);
    } finally {
      setIsTyping(false);
      sendingRef.current = false;
    }
  }, [refreshThreads]);

  const removeThread = useCallback(async (id: string) => {
    try {
      await apiDeleteThread(id);
    } catch {
      // Optimistically drop it locally even if the server call failed.
    }
    setThreads(prev => prev.filter(t => t.id !== id));
    if (activeRef.current === id) startNewThread();
  }, [startNewThread]);

  return {
    threads,
    activeThreadId,
    messages,
    isTyping,
    threadsLoading,
    messagesLoading,
    send,
    selectThread,
    startNewThread,
    removeThread,
  };
}
