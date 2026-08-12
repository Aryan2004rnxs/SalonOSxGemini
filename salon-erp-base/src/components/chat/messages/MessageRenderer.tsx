import AudioMessage from './AudioMessage';
import CardMessage from './CardMessage';
import ComparisonCard from './ComparisonCard';
import DerivationCard from './DerivationCard';
import ImageMessage from './ImageMessage';
import TextMessage from './TextMessage';
import type { ChatMessage, ComparisonCard as ComparisonCardData, DerivationCard as DerivationCardData, MessagePart } from '../types';

interface MessageRendererProps {
  message: ChatMessage;
  /** Invoked when a card action button is pressed (re-sends its prompt). */
  onAction?: (prompt: string) => void;
}

type AnyCard = Extract<MessagePart, { type: 'card' }>;
type TitleRowsCard = Extract<AnyCard, { title: string }>;

/**
 * Every field any card kind might carry, all optional.
 *
 * The guards below probe through this instead of through `Partial<AnyCard>`: Partial
 * distributes over a union, so `Partial<AnyCard>.title` doesn't typecheck once one
 * member (DerivationCard) lacks `title`. That is TypeScript describing the exact
 * hazard at runtime — a card part is a union whose members share only `type` — so the
 * probe is deliberately structural and field access is `unknown`, forcing each guard
 * to state what it actually requires rather than trusting the tag.
 */
interface CardProbe {
  kind?: unknown;
  title?: unknown;
  rows?: unknown;
  answer?: unknown;
  steps?: unknown;
  assumptions?: unknown;
  groups?: unknown;
  periods?: unknown;
  delta?: unknown;
}

/**
 * True only if the part actually CARRIES the doc 09 §3 derivation shape.
 *
 * Dispatching on `kind` alone is what blanked the screen on "what is Rio's
 * salary": tools/team_salary.py tags its title/rows card `kind: "derivation"`,
 * DerivationCard read `answer.label` off an absent `answer`, and the TypeError
 * propagated to the React root — one bad card part, whole app white.
 *
 * So `kind` is treated as a HINT and the shape as the authority. That is also
 * the only formulation that repairs history: these cards are already persisted
 * in ADK session events, so a backend-only fix would leave every existing
 * thread crashing on open, forever.
 */
function isDerivation(part: AnyCard): part is DerivationCardData {
  const p = part as CardProbe;
  return p.kind === 'derivation'
    && typeof p.answer === 'object' && p.answer !== null
    && Array.isArray(p.steps)
    && Array.isArray(p.assumptions)
    && Array.isArray(p.groups);
}

/** Same contract as isDerivation: both periods must exist, since ComparisonCard destructures them. */
function isComparison(part: AnyCard): part is ComparisonCardData {
  const p = part as CardProbe;
  return p.kind === 'comparison'
    && Array.isArray(p.periods) && p.periods.length >= 2
    && !!p.periods[0] && !!p.periods[1]
    && typeof p.delta === 'object' && p.delta !== null;
}

/** The fallback layout needs both a title and a rows ARRAY; anything less renders nothing. */
function isTitleRows(part: AnyCard): part is TitleRowsCard {
  const p = part as CardProbe;
  return typeof p.title === 'string' && Array.isArray(p.rows);
}

/**
 * Renders every part of a message via the matching part component.
 *
 * A `card` part dispatches by SHAPE, not by `kind` (see isDerivation above),
 * then falls back to the title/rows CardMessage, then to nothing. Per doc 09 §3,
 * "an unknown kind must render as a graceful fallback, never crash" — the PWA's
 * service-worker caching means an old client can receive a new kind for days
 * after a backend deploy, and a mislabelled kind is the same problem arriving
 * from the other direction.
 */
export default function MessageRenderer({ message, onAction }: MessageRendererProps) {
  return (
    <>
      {message.parts.map((part, i) => {
        switch (part.type) {
          case 'text':
            return <TextMessage key={i} text={part.text} />;
          case 'card': {
            if (isDerivation(part)) return <DerivationCard key={i} {...part} />;
            if (isComparison(part)) return <ComparisonCard key={i} {...part} />;
            // Everything else — legacy cards, unrecognised kinds, and kinds whose
            // dedicated layout this bundle predates — renders as title/rows if the
            // data is there at all, and as nothing if it isn't.
            if (isTitleRows(part)) {
              return (
                <CardMessage
                  key={i}
                  title={part.title}
                  rows={part.rows}
                  footer={part.footer}
                  actions={part.actions}
                  onAction={onAction}
                />
              );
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
