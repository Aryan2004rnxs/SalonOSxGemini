import { Download } from 'lucide-react';

interface ImageMessageProps {
  url: string;
  downloadUrl: string;
  caption?: string;
}

/** Marketing-poster panel (Phase 2: Imagen 3 output saved to GCS). */
export default function ImageMessage({ url, downloadUrl, caption }: ImageMessageProps) {
  return (
    <div className="ai-image-part">
      <img src={url} alt={caption ?? 'Generated marketing poster'} className="ai-image-preview" loading="lazy" />
      {caption && <p className="ai-image-caption text-small">{caption}</p>}
      <a className="btn btn-secondary ai-image-download" href={downloadUrl} download target="_blank" rel="noreferrer">
        <Download size={14} /> Download poster
      </a>
    </div>
  );
}
