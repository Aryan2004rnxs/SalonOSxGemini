/**
 * Did the assistant say a number it was never given?
 *
 * ── WHY THIS EXISTS ───────────────────────────────────────────────────────────────────────
 *
 * Invariant I1 says the model never produces a number. In text chat that is structural: figures
 * arrive in a tool payload and render in a card the model does not write.
 *
 * Voice breaks that, because the model speaks freely. A native-audio model asked "so what's my
 * salary?" can say "about five and a half thousand" over a payload that says ₹5,480 — fluent,
 * confident, and wrong, on the one screen where being wrong is least acceptable.
 *
 * The Live API's `output_audio_transcription` gives us the text of what was ACTUALLY SPOKEN. So
 * the check is: pull every number out of that transcript, and confirm each one appears in the
 * tool payload the answer was built from. Anything else is a number the model invented.
 *
 * This does not stop the audio — by the time we have the transcript it has been heard. What it
 * does is make the failure VISIBLE: the caller surfaces the authoritative figures on screen and
 * logs the divergence, instead of a wrong number passing silently.
 *
 * ── WHAT IT DELIBERATELY ALLOWS ───────────────────────────────────────────────────────────
 *
 * Spoken language is not a spreadsheet, and a linter that cries wolf gets switched off:
 *
 *   • Number WORDS pass ("five thousand four hundred and eighty"). Matching spoken-word
 *     numerals across English, Hindi and Marathi is its own research project, and getting it
 *     wrong in Marathi would flag every correct answer. The instruction in live.py tells the
 *     model to speak figures as words precisely because that is the readable form — so in
 *     practice this catches the digit-shaped hallucinations, which is the dangerous class:
 *     a spoken "5,480" that should have been "5,840".
 *   • Small integers up to SMALL_NUMBER_CEILING pass. "one or two things", "the first three" —
 *     counting words are not claims about money.
 *   • Dates, times and percentages present in the payload pass like any other figure.
 *
 * It is a smoke detector, not a proof. Its job is that a wrong rupee figure never passes
 * silently, and for that it only has to be right about digits.
 */

/** Numbers at or below this are conversational, not financial. */
export const SMALL_NUMBER_CEILING = 20;

export interface DigitLintResult {
  ok: boolean;
  /** Numbers spoken that appear nowhere in the payload. */
  unsupported: string[];
  /** Every number found in the transcript, for logging. */
  spoken: string[];
}

/**
 * Every numeric token in a string, normalised.
 *
 * Strips Indian digit grouping ("5,480" and "5480" are the same number) and trailing zeros
 * after a decimal point ("300" matches "300.00", which is how NUMERIC comes back from
 * PostgREST). Also handles Devanagari digits, since a Hindi or Marathi reply may use them.
 */
export function extractNumbers(text: string): string[] {
  if (!text) return [];

  // Devanagari ०–९ → ASCII, so a Marathi transcript compares against an ASCII payload.
  const ascii = text.replace(/[०-९]/g, d => String(d.charCodeAt(0) - 0x0966));

  const out: string[] = [];
  for (const raw of ascii.match(/\d[\d,]*(?:\.\d+)?/g) ?? []) {
    const cleaned = raw.replace(/,/g, '');
    if (!cleaned) continue;
    out.push(normaliseNumber(cleaned));
  }
  return out;
}

/** "5,480.00" → "5480", "0.50" → "0.5". Comparison form only, never displayed. */
export function normaliseNumber(value: string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  // Not toFixed: that would turn 5480 into "5480.00" and lose the point of normalising.
  return String(n);
}

/**
 * Pull every number out of an arbitrary tool payload.
 *
 * Walks the whole structure rather than reading known fields, because the payload shape varies
 * per tool and a linter that only checked `total` would miss the per-step amounts a derivation
 * is mostly made of. Over-collecting is the safe direction: a number in the payload is by
 * definition one the model was allowed to say.
 */
export function collectPayloadNumbers(payload: unknown, depth = 0): Set<string> {
  const found = new Set<string>();
  if (payload == null || depth > 8) return found;

  if (typeof payload === 'number') {
    found.add(normaliseNumber(String(payload)));
    return found;
  }
  if (typeof payload === 'string') {
    for (const n of extractNumbers(payload)) found.add(n);
    return found;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      for (const n of collectPayloadNumbers(item, depth + 1)) found.add(n);
    }
    return found;
  }
  if (typeof payload === 'object') {
    for (const value of Object.values(payload as Record<string, unknown>)) {
      for (const n of collectPayloadNumbers(value, depth + 1)) found.add(n);
    }
  }
  return found;
}

/**
 * Check a spoken transcript against the payloads it was supposed to be built from.
 *
 * `payloads` is every tool result in this turn — a follow-up ("and how does that compare to
 * last month?") legitimately draws on more than one.
 */
export function lintSpokenNumbers(transcript: string, payloads: unknown[]): DigitLintResult {
  const spoken = extractNumbers(transcript);
  if (spoken.length === 0) return { ok: true, unsupported: [], spoken };

  const allowed = new Set<string>();
  for (const p of payloads) {
    for (const n of collectPayloadNumbers(p)) allowed.add(n);
  }

  const unsupported: string[] = [];
  for (const n of spoken) {
    if (allowed.has(n)) continue;

    const value = Number(n);
    // Conversational counting, and the current year — "in 2026" is not a financial claim.
    if (Number.isFinite(value) && Number.isInteger(value) && Math.abs(value) <= SMALL_NUMBER_CEILING) continue;
    if (Number.isFinite(value) && value >= 2020 && value <= 2100 && Number.isInteger(value)) continue;

    unsupported.push(n);
  }

  return { ok: unsupported.length === 0, unsupported, spoken };
}
