// Chat domain + API types for the Hivance AI Copilot.
// The MessagePart union mirrors the orchestrator contract in
// gemini-orchestrator/app/schemas.py — keep the two in sync.

export interface CardRow {
  label: string;
  value: string;
  /**
   * The arithmetic behind `value` — "₹20 × 14 haircuts", "₹5,000 base".
   * The pay tools (tools/salary.py, tools/team_salary.py) have always sent this;
   * it was dropped in transit by a schemas.py CardRow that didn't declare it, so a
   * pay card showed a figure with no working. Doc 07 §6's question is "what is my
   * salary this month, AND HOW DID YOU GET THAT" — this field is the second half.
   */
  detail?: string;
  /** Render this row as the headline metric of the card. */
  emphasis?: boolean;
}

export interface CardAction {
  /** Button label shown to the user. */
  label: string;
  /** Prompt re-sent to the agent when the button is pressed. */
  prompt: string;
}

/** doc 09 §3 `derivation` card — the analyst's core answer shape. */
export interface DerivationStep {
  label: string;
  formula: string;
  value: string | number;
}

export interface DerivationGroup {
  label: string;
  included: string[];
  /** Where owner disagreement usually surfaces — required, not optional (doc 09 §3). */
  excluded: string[];
}

export interface DerivationCard {
  type: 'card';
  kind: 'derivation';
  answer: { label: string; value: string | number; currency: string };
  steps: DerivationStep[];
  assumptions: string[];
  groups: DerivationGroup[];
  disclaimer: string;
}

/** doc 09 §3 `comparison` card — "two periods, deltas." */
export interface ComparisonCard {
  type: 'card';
  kind: 'comparison';
  metric_label: string;
  periods: [{ label: string; value: string | number }, { label: string; value: string | number }];
  delta: { value: string | number; percent_change: string | number | null };
  currency: string;
}

/**
 * A single renderable block inside an assistant (or user) message.
 * Phase 1 emits `text` and `card`; `audio` and `image` are wired for Phase 2
 * (voice replies and Imagen marketing posters) but render today if present.
 * `derivation`/`comparison` are the analyst's cards (session 6, doc 09 §3) —
 * a card with an unrecognised `kind` (or none) falls back to the legacy
 * title/rows layout, matching doc 09 §3's "unknown kind must render as a
 * graceful fallback, never crash."
 */
export type MessagePart =
  | { type: 'text'; text: string }
  | {
      type: 'card';
      /**
       * Present on every card except the oldest ones. A title/rows card may legitimately
       * carry a kind that only names its subject (`staff_pay`) rather than a distinct
       * layout — kind is a hint, never a promise about shape. See MessageRenderer.
       */
      kind?: string;
      title: string;
      rows: CardRow[];
      /** Provenance / caveat line under the rows ("Set by the owner on 2026-08-01"). */
      footer?: string;
      actions?: CardAction[];
    }
  | DerivationCard
  | ComparisonCard
  | { type: 'audio'; url: string; transcript?: string }
  | {
      type: 'image';
      /**
       * Displayable URL. For a live upload preview this is set directly. For our
       * server media it is resolved from `storagePath` into a short-lived signed URL.
       */
      url?: string;
      /** Private-bucket object key; resolved to a signed URL by the service layer. */
      storagePath?: string;
      /** Download-disposition URL. Absent for user uploads (nothing to "save as poster"). */
      downloadUrl?: string;
      caption?: string;
      /** 'upload' = a photo the user attached; 'generated' = an AI poster. Defaults to 'generated'. */
      kind?: 'upload' | 'generated';
    };

export type ChatRole = 'user' | 'assistant';

export interface ChatMessage {
  id: string;
  role: ChatRole;
  parts: MessagePart[];
  /** ISO timestamp. */
  createdAt: string;
  /** Set when this message reports a client/transport error rather than a real reply. */
  error?: boolean;
}

export interface ChatThread {
  id: string;
  title: string;
  /** ISO timestamp of the last activity. */
  updatedAt: string;
}

/* ── Wire shapes (snake_case), matching the FastAPI orchestrator responses ── */

export interface ChatResponseDTO {
  session_id: string;
  parts: MessagePart[];
}

export interface SessionSummaryDTO {
  id: string;
  title: string;
  updated_at: string;
}

export interface SessionMessageDTO {
  id: string;
  role: ChatRole;
  parts: MessagePart[];
  created_at: string;
}

export interface SessionDetailDTO {
  id: string;
  title: string;
  messages: SessionMessageDTO[];
}
