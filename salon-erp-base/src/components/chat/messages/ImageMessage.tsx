import { Download } from 'lucide-react';

interface ImageMessageProps {
  url: string;
  downloadUrl?: string;
  caption?: string;
  /** 'upload' renders a bare attached photo; 'generated' adds the download affordance. */
  kind?: 'upload' | 'generated';
}

/**
 * Renders an image part. Uploads (a photo the user attached) show just the image;
 * generated posters (Phase A4) add a download button. URLs are short-lived Supabase
 * signed URLs resolved by the send/history flow — this component only displays them.
 */
export default function ImageMessage({ url, downloadUrl, caption, kind = 'generated' }: ImageMessageProps) {
  const isUpload = kind === 'upload';
  return (
    <div className="ai-image-part">
      <img
        src={url}
        alt={caption ?? (isUpload ? 'Attached image' : 'Generated marketing poster')}
        className="ai-image-preview"
        loading="lazy"
      />
      {caption && <p className="ai-image-caption text-small">{caption}</p>}
      {!isUpload && downloadUrl && (
        <a className="btn btn-secondary ai-image-download" href={downloadUrl} download target="_blank" rel="noreferrer">
          <Download size={14} /> Download poster
        </a>
      )}
    </div>
  );
}
