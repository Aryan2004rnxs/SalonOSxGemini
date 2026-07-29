import AudioMessage from './AudioMessage';
import CardMessage from './CardMessage';
import ImageMessage from './ImageMessage';
import TextMessage from './TextMessage';
import type { ChatMessage } from '../types';

interface MessageRendererProps {
  message: ChatMessage;
  /** Invoked when a card action button is pressed (re-sends its prompt). */
  onAction?: (prompt: string) => void;
}

/** Renders every part of a message via the matching part component. */
export default function MessageRenderer({ message, onAction }: MessageRendererProps) {
  return (
    <>
      {message.parts.map((part, i) => {
        switch (part.type) {
          case 'text':
            return <TextMessage key={i} text={part.text} />;
          case 'card':
            return <CardMessage key={i} title={part.title} rows={part.rows} actions={part.actions} onAction={onAction} />;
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
