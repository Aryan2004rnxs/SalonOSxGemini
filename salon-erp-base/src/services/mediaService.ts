// Client for AI Copilot media (uploads + signed reads) against Supabase Storage.
//
// Files live in ONE private bucket, `ai-media`, under an org-scoped key:
//     ai-media/{org_id}/{user_id}/{yyyy}/{mm}/{uuid}.{ext}
// The first path folder IS the tenant, so Storage RLS (see docs/ai_media.sql) makes
// cross-salon read/write physically impossible — this module never bypasses that.
//
// Uploads go browser → Storage directly (bytes never touch the orchestrator). The
// bucket is private, so images are served only via short-lived SIGNED urls minted
// here, which themselves pass through the org read policy.

import { supabase } from '../lib/supabase';

export const AI_MEDIA_BUCKET = 'ai-media';

/** Accepted image types — must stay in sync with the bucket's allowed_mime_types. */
export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
/** Max upload size — must stay in sync with the bucket's file_size_limit (10 MB). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const SIGNED_URL_TTL_SECONDS = 60 * 60; // 1 hour — long enough for a chat session render.

export type MediaErrorCode =
  | 'NOT_AUTHENTICATED'
  | 'NO_ORG'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_TYPE'
  | 'UPLOAD_FAILED'
  | 'RECORD_FAILED'
  | 'SIGN_FAILED';

export class MediaError extends Error {
  readonly code: MediaErrorCode;
  constructor(message: string, code: MediaErrorCode) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

/** A media row the caller owns/can see, as needed by the chat UI. */
export interface UploadedMedia {
  mediaId: string;
  storagePath: string;
  mimeType: string;
  bytes: number;
  width: number | null;
  height: number | null;
}

interface Identity {
  userId: string;
  orgId: string;
  branchId: string | null;
}

/** Read identity fresh from the live session; its JWT carries org/branch under app_metadata. */
async function currentIdentity(): Promise<Identity> {
  const { data: { session } } = await supabase.auth.getSession();
  const user = session?.user;
  if (!user) throw new MediaError('Your session has expired. Please sign in again.', 'NOT_AUTHENTICATED');

  const meta = (user.app_metadata ?? {}) as Record<string, unknown>;
  const orgId = typeof meta.org_id === 'string' ? meta.org_id : '';
  if (!orgId) throw new MediaError('No active salon on your session.', 'NO_ORG');

  return {
    userId: user.id,
    orgId,
    branchId: typeof meta.branch_id === 'string' ? meta.branch_id : null,
  };
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/** Build the org-scoped object key. Padded month keeps keys lexically sortable. */
function buildObjectKey(id: Identity, mime: string, now: Date): string {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const ext = EXT_BY_MIME[mime] ?? 'bin';
  return `${id.orgId}/${id.userId}/${yyyy}/${mm}/${crypto.randomUUID()}.${ext}`;
}

/** Read the natural pixel size of an image blob; best-effort (null on failure). */
async function readDimensions(file: Blob): Promise<{ width: number | null; height: number | null }> {
  try {
    const bitmap = await createImageBitmap(file);
    const dims = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dims;
  } catch {
    return { width: null, height: null };
  }
}

/**
 * Upload one image to `ai-media` and record its metadata row.
 *
 * Storage RLS enforces the key is `{yourOrg}/{yourUid}/…`; the `ai_media` insert policy
 * re-checks org + author. Validation here is UX-first — the bucket and RLS are the real
 * guardrails. `sessionId` is null while the file is staged in the composer; it's stamped
 * on the row later once the message is sent (see the chat send flow).
 */
export async function uploadImage(file: File, sessionId?: string | null): Promise<UploadedMedia> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new MediaError('That image is over the 10 MB limit.', 'FILE_TOO_LARGE');
  }
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type as (typeof ACCEPTED_IMAGE_TYPES)[number])) {
    throw new MediaError('Please use a PNG, JPG, or WebP image.', 'UNSUPPORTED_TYPE');
  }

  const id = await currentIdentity();
  const key = buildObjectKey(id, file.type, new Date());
  const { width, height } = await readDimensions(file);

  const { error: uploadErr } = await supabase.storage
    .from(AI_MEDIA_BUCKET)
    .upload(key, file, { contentType: file.type, upsert: false });
  if (uploadErr) {
    throw new MediaError(`Upload failed: ${uploadErr.message}`, 'UPLOAD_FAILED');
  }

  const { data: row, error: rowErr } = await supabase
    .from('ai_media')
    .insert({
      org_id: id.orgId,
      branch_id: id.branchId,
      // user_id defaults to auth.uid() in the table; set explicitly for clarity.
      user_id: id.userId,
      session_id: sessionId ?? null,
      kind: 'UPLOAD',
      status: 'READY',
      storage_path: key,
      mime_type: file.type,
      bytes: file.size,
      width,
      height,
    })
    .select('id')
    .single();

  if (rowErr || !row) {
    // Don't leave an orphaned object if the metadata insert failed.
    await supabase.storage.from(AI_MEDIA_BUCKET).remove([key]).catch(() => { });
    throw new MediaError(`Could not record the upload: ${rowErr?.message ?? 'unknown error'}`, 'RECORD_FAILED');
  }

  return { mediaId: row.id, storagePath: key, mimeType: file.type, bytes: file.size, width, height };
}

/** Mint a short-lived signed URL to display an object. Gated by the org read policy. */
export async function signedUrl(storagePath: string): Promise<string> {
  const { data, error } = await supabase.storage
    .from(AI_MEDIA_BUCKET)
    .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) {
    throw new MediaError(`Could not load image: ${error?.message ?? 'unknown error'}`, 'SIGN_FAILED');
  }
  return data.signedUrl;
}

/** Signed URL that forces a download (Content-Disposition: attachment). */
export async function signedDownloadUrl(storagePath: string, filename?: string): Promise<string> {
  const { data, error } = await supabase.storage
    .from(AI_MEDIA_BUCKET)
    .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS, { download: filename ?? true });
  if (error || !data?.signedUrl) {
    throw new MediaError(`Could not prepare download: ${error?.message ?? 'unknown error'}`, 'SIGN_FAILED');
  }
  return data.signedUrl;
}

/** Stamp staged uploads with the thread id once the message is sent. Best-effort. */
export async function attachMediaToSession(mediaIds: string[], sessionId: string): Promise<void> {
  if (mediaIds.length === 0) return;
  await supabase.from('ai_media').update({ session_id: sessionId }).in('id', mediaIds);
}
