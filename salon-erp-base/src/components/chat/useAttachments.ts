import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ACCEPTED_IMAGE_TYPES,
  MAX_UPLOAD_BYTES,
  MediaError,
  uploadImage,
} from '../../services/mediaService';
import type { UploadedMedia } from '../../services/mediaService';

/** Ceiling on images per outgoing message — keeps the composer and the model prompt sane. */
export const MAX_ATTACHMENTS = 4;

/** One image staged in the composer, from selection through upload to ready/failed. */
export interface StagedAttachment {
  localId: string;
  fileName: string;
  /** Object URL for the instant thumbnail; revoked when removed/cleared. */
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  errorMessage?: string;
  /** Present once the upload + metadata row succeed. */
  media?: UploadedMedia;
}

export interface UseAttachments {
  staged: StagedAttachment[];
  /** True while any file is still uploading — send must wait for these. */
  hasPending: boolean;
  /** True when there's at least one uploaded image ready to send (derived from state). */
  hasReady: boolean;
  canAttachMore: boolean;
  add: (files: FileList | File[]) => void;
  remove: (localId: string) => void;
  clear: () => void;
  /** The successfully-uploaded media, ready to ride along a message. */
  readyMedia: () => UploadedMedia[];
}

/**
 * Owns the composer's image attachments: uploads each pick immediately to Supabase
 * Storage (via mediaService, org-scoped + RLS-enforced), and tracks its lifecycle so
 * the UI can show progress, errors, and remove controls. `onError` surfaces friendly
 * messages (wired to the toast in AIPage). Client-side type/size checks here are for
 * fast feedback only — the bucket + RLS remain the real guardrails.
 */
export function useAttachments(onError?: (message: string) => void): UseAttachments {
  const [staged, setStaged] = useState<StagedAttachment[]>([]);

  // Mirror kept in lockstep with `staged` so callbacks (add/readyMedia) read the
  // latest synchronously. Every writer updates the ref inside the setState updater,
  // never via an effect — an effect runs after commit, which would make a
  // render-time reader (canSend) see stale data.
  const stagedRef = useRef<StagedAttachment[]>([]);
  const commit = useCallback(
    (updater: (prev: StagedAttachment[]) => StagedAttachment[]) =>
      setStaged(prev => {
        const next = updater(prev);
        stagedRef.current = next;
        return next;
      }),
    [],
  );

  // Revoke any outstanding preview object URLs when the hook unmounts (e.g. the user
  // navigates away from the chat with images still staged) — otherwise they leak.
  useEffect(() => () => { stagedRef.current.forEach(s => URL.revokeObjectURL(s.previewUrl)); }, []);

  const add = useCallback((files: FileList | File[]) => {
    const list = Array.from(files);
    const remaining = MAX_ATTACHMENTS - stagedRef.current.length;
    if (remaining <= 0) {
      onError?.(`You can attach up to ${MAX_ATTACHMENTS} images.`);
      return;
    }
    if (list.length > remaining) {
      onError?.(`Only ${remaining} more image${remaining === 1 ? '' : 's'} can be attached.`);
    }

    for (const file of list.slice(0, remaining)) {
      if (!ACCEPTED_IMAGE_TYPES.includes(file.type as (typeof ACCEPTED_IMAGE_TYPES)[number])) {
        onError?.('Please use a PNG, JPG, or WebP image.');
        continue;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        onError?.('That image is over the 10 MB limit.');
        continue;
      }

      const localId = crypto.randomUUID();
      const previewUrl = URL.createObjectURL(file);
      commit(prev => [...prev, { localId, fileName: file.name, previewUrl, status: 'uploading' }]);

      uploadImage(file)
        .then(media =>
          commit(prev => prev.map(s => (s.localId === localId ? { ...s, status: 'ready', media } : s))),
        )
        .catch((err: unknown) => {
          const message = err instanceof MediaError ? err.message : 'Upload failed. Please try again.';
          onError?.(message);
          commit(prev =>
            prev.map(s => (s.localId === localId ? { ...s, status: 'error', errorMessage: message } : s)),
          );
        });
    }
  }, [onError, commit]);

  const remove = useCallback((localId: string) => {
    commit(prev => {
      const target = prev.find(s => s.localId === localId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter(s => s.localId !== localId);
    });
  }, [commit]);

  const clear = useCallback(() => {
    commit(prev => {
      prev.forEach(s => URL.revokeObjectURL(s.previewUrl));
      return [];
    });
  }, [commit]);

  const readyMedia = useCallback(
    () => stagedRef.current.filter(s => s.status === 'ready' && s.media).map(s => s.media!),
    [],
  );

  return {
    staged,
    hasPending: staged.some(s => s.status === 'uploading'),
    hasReady: staged.some(s => s.status === 'ready' && s.media),
    canAttachMore: staged.length < MAX_ATTACHMENTS,
    add,
    remove,
    clear,
    readyMedia,
  };
}
