import { useMemo } from 'react';
import { Calendar, Sparkles, X, AlertTriangle } from 'lucide-react';
import { todayPlus, todayString, shortDateLabel } from '../lib/dates';
import './RecallDatePicker.css';

/**
 * "When should we see them again?" — one question, one answer.
 *
 * ============================================================================
 * WHAT THIS REPLACES, AND WHY IT FELT BROKEN
 * ============================================================================
 * The old control expressed ONE value (a date) through FOUR mechanisms: a 4-cell mode grid
 * ('NONE' | '15_DAYS' | '45_DAYS' | 'CUSTOM_DAYS'), a hidden fifth mode ('CUSTOM_DATE'), a
 * number stepper, and a date input. That produced three real bugs, not just clutter:
 *
 *   1. NOTHING EVER LOOKED SELECTED for a returning customer. Loading a stored recall set the
 *      mode to 'CUSTOM_DATE', which no button in the grid matched — so all four rendered inactive
 *      while a date was plainly set below them.
 *
 *   2. A ONE-WAY DOOR. The only route to a specific date was a 12px underlined text link, and it
 *      was hidden once used (`callbackType !== 'CUSTOM_DATE'`). Getting back to a preset silently
 *      overwrote the date just picked.
 *
 *   3. "NO RECALL" WAS A DELETE WEARING A FILTER'S CLOTHES. It blanked the date, which the
 *      checkout then wrote as NULL — erasing a stored recall with no warning and no undo.
 *
 * ============================================================================
 * THE FIX: THERE IS NO MODE
 * ============================================================================
 * State is one nullable date string. Every chip is the same control producing the same kind of
 * value, so there is nothing to be "in the wrong mode" for. Chips show the RESULTING DATE, not
 * just the interval — "4 wk · Sat 5 Sep" — because the stylist is agreeing a day with a person,
 * and "45 days" is a number nobody can picture. The calendar is a peer chip, always visible,
 * never a fallback.
 *
 * Clearing is explicit and only offered when there is something to clear.
 *
 * ============================================================================
 * THE SUGGESTION SLOT — DELIBERATELY SOURCE-AGNOSTIC
 * ============================================================================
 * `suggestion` is how a recommended interval reaches this component, and it does NOT care where
 * that number came from. Today it is arithmetic: the median gap between this customer's own past
 * visits (get_recall_context, migration 020).
 *
 * Tomorrow it can be a model. An AI step that reads the services just billed and concludes "root
 * touch-up in 3 weeks, not a full colour in 6" — a judgement no interval maths can reach —
 * populates exactly the same prop with `source: 'AI'` and a one-line `reason`. Nothing in this
 * component changes.
 *
 * That is why `reason` exists at all: a suggestion a stylist cannot interrogate is one they will
 * either accept blindly or stop trusting. "Usually every ~5 weeks" invites a glance. An
 * unexplained date invites a shrug. This holds doubly for AI, so the contract requires the
 * explanation up front rather than leaving it optional for later.
 */

export type RecallSuggestionSource = 'HISTORY' | 'AI';

export interface RecallSuggestion {
  /** Days from today. Clamped by the caller to something bookable. */
  days: number;
  /**
   * Why this number — shown verbatim next to the chip.
   * e.g. "Usually every ~5 weeks" (HISTORY) or "Colour roots need 3 weeks" (AI).
   */
  reason: string;
  source: RecallSuggestionSource;
}

export interface RecallDatePickerProps {
  /** 'YYYY-MM-DD', or null for no recall. */
  value: string | null;
  onChange: (next: string | null) => void;
  /** Optional recommendation. Rendered first and marked; never auto-applied. */
  suggestion?: RecallSuggestion | null;
  /** Upper bound, mirroring the staff booking ceiling so a recall is always bookable. */
  maxDays?: number;
  /** True when the customer already had a stored recall — changes the clear button's wording. */
  hasStoredValue?: boolean;
}

/** Weeks read the way salons talk. Days below a fortnight, where "1 wk" would lose precision. */
function intervalLabel(days: number): string {
  if (days < 14) return `${days} d`;
  const weeks = Math.round(days / 7);
  return weeks % 4 === 0 && weeks >= 8 ? `${weeks / 4} mo` : `${weeks} wk`;
}

/**
 * The standing options: fringe/beard tidy, haircut, colour roots, longer cycles.
 *
 * Four, not eight. These are the intervals a salon actually works to; anything else is a specific
 * agreement and belongs in the calendar, where the stylist picks the real day.
 */
const PRESET_DAYS = [14, 28, 42, 56];

export default function RecallDatePicker({
  value,
  onChange,
  suggestion,
  maxDays = 180,
  hasStoredValue = false,
}: RecallDatePickerProps) {
  const today = todayString();

  const presets = useMemo(
    () => PRESET_DAYS.filter(d => d <= maxDays).map(days => ({ days, date: todayPlus(days) })),
    [maxDays]
  );

  const suggested = useMemo(() => {
    if (!suggestion || suggestion.days < 1 || suggestion.days > maxDays) return null;
    return { ...suggestion, date: todayPlus(suggestion.days) };
  }, [suggestion, maxDays]);

  // A stored date can sit in the past — the customer never came back, or nobody cleared it. Worth
  // flagging rather than styling quietly: it means the recall did not happen.
  const isPast = Boolean(value && value < today);

  // Only true for a date the calendar produced. A preset that happens to equal the suggestion
  // must not light up two chips at once.
  const matchesPreset = presets.some(p => p.date === value);
  const matchesSuggestion = suggested?.date === value;
  const isCustom = Boolean(value) && !matchesPreset && !matchesSuggestion;

  return (
    <div className="rdp">
      <div className="rdp-header">
        <label className="rdp-label">
          <Calendar size={13} /> Next visit
        </label>
        {value && (
          <button
            type="button"
            className="rdp-clear"
            onClick={() => onChange(null)}
            /* Only rendered when something is set, so it can never be mistaken for a filter the
               way the old always-present "No Recall" button was. */
          >
            <X size={11} /> {hasStoredValue ? 'Remove recall' : 'Clear'}
          </button>
        )}
      </div>

      <div className="rdp-chips">
        {suggested && (
          <button
            type="button"
            className={`rdp-chip rdp-chip-suggested ${matchesSuggestion ? 'active' : ''}`}
            onClick={() => onChange(suggested.date)}
            title={suggested.reason}
          >
            <Sparkles size={11} />
            <span className="rdp-chip-interval">{intervalLabel(suggested.days)}</span>
            <span className="rdp-chip-date">{shortDateLabel(suggested.date)}</span>
          </button>
        )}

        {presets.map(p => (
          <button
            key={p.days}
            type="button"
            className={`rdp-chip ${value === p.date ? 'active' : ''}`}
            onClick={() => onChange(p.date)}
          >
            <span className="rdp-chip-interval">{intervalLabel(p.days)}</span>
            {/* The resulting day, because that is what gets agreed out loud. */}
            <span className="rdp-chip-date">{shortDateLabel(p.date)}</span>
          </button>
        ))}

        {/*
          A peer, not a fallback. A <label> wrapping a native date input: the picker every phone
          user already knows, with min/max enforced by the platform. Sized to cover the chip rather
          than display:none'd — Safari will not open a picker for an input with no box.
        */}
        <label className={`rdp-chip rdp-chip-calendar ${isCustom ? 'active' : ''}`}>
          <Calendar size={12} />
          <span className="rdp-chip-interval">
            {isCustom && value ? shortDateLabel(value) : 'Pick date'}
          </span>
          <input
            type="date"
            value={value ?? ''}
            min={today}
            max={todayPlus(maxDays)}
            onChange={e => onChange(e.target.value || null)}
          />
        </label>
      </div>

      {suggested && !value && (
        <p className="rdp-reason">
          <Sparkles size={10} /> {suggested.reason}
        </p>
      )}

      {value && (
        <div className={`rdp-confirm ${isPast ? 'past' : ''}`}>
          {isPast
            ? <><AlertTriangle size={12} /> That date has passed — pick a new one or remove it.</>
            : <>Recall set for <strong>{shortDateLabel(value)}</strong></>}
        </div>
      )}
    </div>
  );
}
