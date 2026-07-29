// Client for the Hivance AI orchestrator (gemini-orchestrator on Cloud Run).
//
// Every request carries the current *Supabase* access token as a Bearer
// credential. The backend runs all of its data-tool queries under that same
// token, so Postgres RLS scopes what the AI can see to exactly what the
// signed-in user may see — never more. No API keys live in the client bundle.

import { supabase } from '../lib/supabase';
import { signedDownloadUrl, signedUrl } from './mediaService';
import type {
  ChatMessage,
  ChatResponseDTO,
  ChatThread,
  MessagePart,
  SessionDetailDTO,
  SessionMessageDTO,
  SessionSummaryDTO,
} from '../components/chat/types';

const RAW_BASE = import.meta.env.VITE_ORCHESTRATOR_URL as string | undefined;

export type AIErrorCode = 'NOT_CONFIGURED' | 'NOT_AUTHENTICATED' | 'REQUEST_FAILED';

export class AIServiceError extends Error {
  readonly code: AIErrorCode;
  constructor(message: string, code: AIErrorCode) {
    super(message);
    this.name = 'AIServiceError';
    this.code = code;
  }
}

function baseUrl(): string {
  if (!RAW_BASE) {
    throw new AIServiceError(
      'AI backend is not configured (VITE_ORCHESTRATOR_URL missing).',
      'NOT_CONFIGURED',
    );
  }
  return RAW_BASE.replace(/\/+$/, '');
}

async function authHeaders(): Promise<Record<string, string>> {
  // Read the token fresh from the client: AuthContext.session can be null right
  // after a cache-hydrated boot, but the Supabase client always holds the live
  // session (and its token already carries org_id/branch_id/role claims).
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) {
    throw new AIServiceError('Your session has expired. Please sign in again.', 'NOT_AUTHENTICATED');
  }
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const headers = { ...(init.headers as Record<string, string> | undefined), ...(await authHeaders()) };
  const res = await fetch(`${baseUrl()}${path}`, { ...init, headers });
  if (!res.ok) {
    throw new AIServiceError(
      `AI request failed (${res.status}).`,
      res.status === 401 || res.status === 403 ? 'NOT_AUTHENTICATED' : 'REQUEST_FAILED',
    );
  }
  return res.json() as Promise<T>;
}

/** One image travelling with a chat turn (referenced by its Storage path, not bytes). */
export interface ChatAttachment {
  media_id: string;
  storage_path: string;
  mime_type: string;
}

/**
 * Send one chat turn. Omit `sessionId` to start a new thread; the backend returns the id.
 * `attachments` reference images already uploaded to Storage; the orchestrator fetches
 * their bytes under the caller's JWT and shows them to the model (wired in Phase A3).
 */
export async function sendChatMessage(params: {
  sessionId?: string;
  message: string;
  attachments?: ChatAttachment[];
}): Promise<ChatResponseDTO> {
  return request<ChatResponseDTO>('/api/ai/chat', {
    method: 'POST',
    body: JSON.stringify({
      session_id: params.sessionId ?? null,
      message: params.message,
      attachments: params.attachments ?? [],
    }),
  });
}

/** List the signed-in user's chat threads (for the sidebar). */
export async function listThreads(): Promise<ChatThread[]> {
  const data = await request<{ sessions: SessionSummaryDTO[] }>('/api/ai/sessions', { method: 'GET' });
  return (data.sessions ?? []).map(toThread);
}

/** Load the full message history of one thread. */
export async function getThreadMessages(sessionId: string): Promise<ChatMessage[]> {
  const data = await request<SessionDetailDTO>(
    `/api/ai/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'GET' },
  );
  return Promise.all((data.messages ?? []).map(toMessage).map(resolveMessageMedia));
}

/**
 * Resolve any image parts that reference a private-bucket `storagePath` into signed
 * URLs (both display + download). Parts that already carry a `url` (live upload
 * previews, or history data-URIs) pass through untouched. A signing failure drops
 * that part rather than failing the whole message.
 */
export async function resolveMessageMedia(msg: ChatMessage): Promise<ChatMessage> {
  if (!msg.parts.some(p => p.type === 'image' && p.storagePath && !p.url)) return msg;

  const parts = (
    await Promise.all(
      msg.parts.map(async (part): Promise<MessagePart | null> => {
        if (part.type !== 'image' || !part.storagePath || part.url) return part;
        try {
          const url = await signedUrl(part.storagePath);
          const downloadUrl =
            part.kind === 'generated' ? await signedDownloadUrl(part.storagePath).catch(() => undefined) : undefined;
          return { ...part, url, downloadUrl };
        } catch {
          return null;
        }
      }),
    )
  ).filter((p): p is MessagePart => p !== null);

  return { ...msg, parts };
}

/** Permanently delete a thread. */
export async function deleteThread(sessionId: string): Promise<void> {
  await request<unknown>(`/api/ai/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

function toThread(s: SessionSummaryDTO): ChatThread {
  return { id: s.id, title: s.title || 'New chat', updatedAt: s.updated_at };
}

function toMessage(m: SessionMessageDTO): ChatMessage {
  return { id: m.id, role: m.role, parts: m.parts ?? [], createdAt: m.created_at };
}
