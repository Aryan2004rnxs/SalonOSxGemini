import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AIServiceError,
  deleteThread as apiDeleteThread,
  getThreadMessages,
  listThreads,
  sendChatMessage,
} from '../../services/aiService';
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
  send: (text: string) => Promise<void>;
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

  const send = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isTyping) return;

    const userMessage: ChatMessage = {
      id: newId(),
      role: 'user',
      parts: [{ type: 'text', text: trimmed }],
      createdAt: new Date().toISOString(),
    };
    setMessages(prev => [...prev, userMessage]);
    setIsTyping(true);

    try {
      const res = await sendChatMessage({ sessionId: activeRef.current ?? undefined, message: trimmed });
      const assistantMessage: ChatMessage = {
        id: newId(),
        role: 'assistant',
        parts: res.parts?.length ? res.parts : [{ type: 'text', text: '(no response)' }],
        createdAt: new Date().toISOString(),
      };
      setMessages(prev => [...prev, assistantMessage]);
      if (!activeRef.current && res.session_id) setActiveThreadId(res.session_id);
      void refreshThreads();
    } catch (err) {
      setMessages(prev => [
        ...prev,
        { id: newId(), role: 'assistant', parts: errorParts(err), createdAt: new Date().toISOString(), error: true },
      ]);
    } finally {
      setIsTyping(false);
    }
  }, [isTyping, refreshThreads]);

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
