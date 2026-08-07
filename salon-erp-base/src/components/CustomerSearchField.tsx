import { User, Search, Loader2, X, CheckCircle2, Calendar } from 'lucide-react';
import type { CustomerSearchResult } from '../services/customerService';
import { shortDateLabel } from '../lib/dates';
import './CustomerSearchField.css';

/**
 * Find-or-create the customer for a bill, by NAME or NUMBER.
 *
 * ============================================================================
 * WHY THIS IS A COMPONENT
 * ============================================================================
 * The billing page rendered this markup three times — billing-first, customer-first step 1, and
 * the charge step — and the copies had already drifted apart. One implementation is what stops
 * the next fix landing in two places out of three.
 *
 * ============================================================================
 * WHAT THE OLD FIELD GOT WRONG
 * ============================================================================
 * 1. It was `type="tel" inputMode="numeric" maxLength={10}` and stripped every non-digit before
 *    searching. The server has supported name matching all along; the input made it unreachable.
 *
 * 2. The result row showed the PHONE NUMBER as the bold primary line and the name as grey
 *    secondary — so after typing a number you got the number back, twice, as the loudest thing on
 *    screen, and nothing told you whether this was a first-timer or a client of six years.
 *
 * 3. Selecting somebody left the search box in place and stacked their details underneath, so the
 *    screen kept asking a question that had already been answered.
 *
 * So: name is primary, visit count and last visit are the supporting line, and the phone is a
 * masked suffix for STAFF/APPRENTICE (the server decides — this component just renders what it
 * is given). On selection the field is REPLACED by an identity card, because the useful state
 * after choosing a person is "this is who we're billing", not "here is the box you just used".
 */

export interface CustomerSearchFieldProps {
  query: string;
  onQueryChange: (value: string) => void;
  results: CustomerSearchResult[];
  isSearching: boolean;
  onSelect: (match: CustomerSearchResult) => void;

  /** Set once a customer is chosen — switches this from a search box to an identity card. */
  selected: { name: string | null; phone: string } | null;
  selectedVisitCount: number | null;
  selectedTags: string[];
  /** Their stored recall date, if any — shown so it isn't invisible until the modal is opened. */
  selectedRecallDate: string | null;
  onClear: () => void;

  /** Opens the notes/history timeline. Omitted when there is no customer to have history. */
  onOpenHistory?: () => void;

  autoFocus?: boolean;
}

/** "3rd visit" reads better than "3 visits" for a person standing in front of you. */
function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]);
}

function visitLabel(count: number | null): string | null {
  if (count == null) return null;
  if (count === 0) return 'First visit';
  // The bill being rung up now isn't recorded yet, so N past visits makes this their (N+1)th.
  return `${ordinal(count + 1)} visit`;
}

export default function CustomerSearchField({
  query,
  onQueryChange,
  results,
  isSearching,
  onSelect,
  selected,
  selectedVisitCount,
  selectedTags,
  selectedRecallDate,
  onClear,
  onOpenHistory,
  autoFocus,
}: CustomerSearchFieldProps) {
  // ── Chosen: an identity card, not a search box ──────────────────────────────
  if (selected) {
    const visits = visitLabel(selectedVisitCount);
    return (
      <div className="csf-selected animate-slide-up">
        <div className="csf-selected-avatar"><CheckCircle2 size={18} /></div>

        <div className="csf-selected-body">
          <div className="csf-selected-name">
            {selected.name || 'Walk-in customer'}
          </div>
          <div className="csf-selected-meta">
            <span>+91 {selected.phone}</span>
            {visits && <><span className="csf-dot">·</span><span>{visits}</span></>}
          </div>

          {(selectedTags.length > 0 || selectedRecallDate) && (
            <div className="csf-selected-chips">
              {/* Surfaced here rather than only inside the recall modal: a stored recall the
                  stylist can't see is one they'll silently overwrite. */}
              {selectedRecallDate && (
                <span className="csf-chip csf-chip-recall">
                  <Calendar size={10} /> Recall {shortDateLabel(selectedRecallDate)}
                </span>
              )}
              {selectedTags.map(t => (
                <span key={t} className="csf-chip">#{t}</span>
              ))}
            </div>
          )}
        </div>

        <div className="csf-selected-actions">
          {onOpenHistory && (
            <button type="button" className="csf-icon-btn" onClick={onOpenHistory} title="Notes & history">
              <User size={15} />
            </button>
          )}
          <button type="button" className="csf-icon-btn" onClick={onClear} title="Choose someone else">
            <X size={15} />
          </button>
        </div>
      </div>
    );
  }

  // ── Searching ──────────────────────────────────────────────────────────────
  const tooShort = query.trim().length > 0 && query.trim().length < 2;
  const noMatches = query.trim().length >= 2 && !isSearching && results.length === 0;

  return (
    <div className="csf-wrap">
      <div className="csf-input-row">
        <Search size={17} className="csf-input-icon" />
        <input
          className="csf-input"
          /*
            Deliberately `type="text"` with no maxLength and no inputMode.
            `type="tel"` + inputMode="numeric" was the whole bug: it summons a numeric keypad on
            mobile, so a stylist physically cannot type a name. text/decimal-free input lets the
            server classify the query instead of the keyboard deciding for the user.
          */
          type="text"
          placeholder="Search name or number"
          value={query}
          onChange={e => onQueryChange(e.target.value)}
          autoFocus={autoFocus}
          autoComplete="off"
          enterKeyHint="search"
        />
        {isSearching
          ? <Loader2 size={17} className="auth-spinner csf-input-trailing" />
          : query.length > 0 && (
            <button type="button" className="csf-clear" onClick={onClear} title="Clear">
              <X size={15} />
            </button>
          )}
      </div>

      {tooShort && <p className="csf-hint">Keep typing — 2 letters or 3 digits.</p>}

      {results.length > 0 && (
        <div className="csf-results animate-slide-up">
          {results.map(r => {
            const visits = visitLabel(r.visitCount);
            return (
              <button type="button" key={r.id} className="csf-result" onClick={() => onSelect(r)}>
                <div className="csf-result-avatar"><User size={15} /></div>
                <div className="csf-result-body">
                  {/* Name first. The identity, not the lookup key. */}
                  <div className="csf-result-name">{r.fullName || 'No name saved'}</div>
                  <div className="csf-result-meta">
                    {visits && <span>{visits}</span>}
                    {r.lastVisitDate && <>
                      {visits && <span className="csf-dot">·</span>}
                      <span>last {shortDateLabel(r.lastVisitDate)}</span>
                    </>}
                  </div>
                </div>
                {/* Masked for STAFF/APPRENTICE by the RPC — enough to disambiguate two Priyas,
                    not enough to harvest the salon's phone book from a list. */}
                <div className="csf-result-phone">{r.phoneDisplay}</div>
              </button>
            );
          })}
        </div>
      )}

      {noMatches && (
        <p className="csf-hint">
          No match — a 10-digit number will start a new customer.
        </p>
      )}
    </div>
  );
}
