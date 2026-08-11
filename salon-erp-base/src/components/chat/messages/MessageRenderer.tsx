import AudioMessage from './AudioMessage';
import CardMessage from './CardMessage';
import ComparisonCard from './ComparisonCard';
import DerivationCard from './DerivationCard';
import ImageMessage from './ImageMessage';
import TextMessage from './TextMessage';
import type { ChatMessage } from '../types';

interface MessageRendererProps {
  message: ChatMessage;
  /** Invoked when a card action button is pressed (re-sends its prompt). */
  onAction?: (prompt: string) => void;
}

/**
 * Renders every part of a message via the matching part component.
 *
 * A `card` part dispatches further by `kind` (doc 09 §3): `derivation` and
 * `comparison` get their own layout; anything else (no kind, or an
 * unrecognised one — a legitimate case once the backend ships a kind this
 * bundle predates) falls back to the legacy title/rows CardMessage. Per doc
 * 09 §3, "an unknown kind must render as a graceful fallback, never crash"
 * — the PWA's service-worker caching means an old client can receive a new
 * kind for days after a backend deploy.
 */
export default function MessageRenderer({ message, onAction }: MessageRendererProps) {
  return (
    <>
      {message.parts.map((part, i) => {
        switch (part.type) {
          case 'text':
            return <TextMessage key={i} text={part.text} />;
          case 'card': {
            if ('kind' in part && part.kind === 'derivation') {
              return <DerivationCard key={i} {...part} />;
            }
            if ('kind' in part && part.kind === 'comparison') {
              return <ComparisonCard key={i} {...part} />;
            }
            // Legacy shape, or an unrecognised kind: render title/rows if
            // present at all — an unknown kind with NO title/rows (a truly
            // new shape this bundle has no layout for) renders nothing
            // rather than crash, which is the graceful-fallback contract.
            if ('title' in part && 'rows' in part) {
              return <CardMessage key={i} title={part.title} rows={part.rows} actions={part.actions} onAction={onAction} />;
            }
            return null;
          }
          case 'audio':
            return <AudioMessage key={i} url={part.url} transcript={part.transcript} />;
          case 'image':
            // No displayable URL (signing failed / malformed part) → render nothing
            // rather than a broken <img>.
            if (!part.url) return null;
            return <ImageMessage key={i} url={part.url} downloadUrl={part.downloadUrl} caption={part.caption} kind={part.kind} />;
          default:
            return null;
        }
      })}
    </>
  );
}
