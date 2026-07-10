import type { ReactNode } from 'react';

interface TextMessageProps {
  text: string;
}

/** Inline **bold** parsing. */
function parseBold(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**')
      ? <strong key={i}>{part.slice(2, -2)}</strong>
      : <span key={i}>{part}</span>,
  );
}

/**
 * Lightweight markdown renderer for assistant text: headings (###, ####),
 * blockquotes, bullet lists ("*" or "-") and bold. Styling classes come from
 * ai-page.css (ai-chat-header, ai-chat-list, ...).
 */
export default function TextMessage({ text }: TextMessageProps) {
  const blocks: ReactNode[] = [];
  let bullets: ReactNode[] = [];

  const flushBullets = (key: string) => {
    if (bullets.length) {
      blocks.push(<ul key={`ul-${key}`} className="ai-chat-list">{bullets}</ul>);
      bullets = [];
    }
  };

  text.split('\n').forEach((line, idx) => {
    const trimmed = line.trim();

    if (trimmed.startsWith('* ') || trimmed.startsWith('- ')) {
      bullets.push(<li key={idx}>{parseBold(trimmed.replace(/^[*-]\s+/, ''))}</li>);
      return;
    }
    flushBullets(String(idx));

    if (line.startsWith('### ')) {
      blocks.push(<h3 key={idx} className="ai-chat-header">{line.slice(4)}</h3>);
    } else if (line.startsWith('#### ')) {
      blocks.push(<h4 key={idx} className="ai-chat-subheader">{line.slice(5)}</h4>);
    } else if (trimmed.startsWith('> ')) {
      blocks.push(<blockquote key={idx} className="ai-chat-blockquote">{parseBold(trimmed.slice(2).replace(/"/g, ''))}</blockquote>);
    } else if (trimmed !== '') {
      blocks.push(<p key={idx} className="ai-chat-p">{parseBold(line)}</p>);
    }
  });
  flushBullets('end');

  return <div className="ai-text-part">{blocks}</div>;
}
