import type { ReactNode } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';

/**
 * Shared building blocks for the Settings hub and its detail screens.
 *
 * The hub is deliberately a flat list of destinations: a row shows an icon, a short
 * label, and — where there is one — the live value of that setting. Explanations live
 * once at the top of the detail screen (`DetailScreen`'s `intro`), never repeated under
 * every row. That's what keeps the hub scannable instead of readable.
 */

/* ─── Group ─────────────────────────────────────────────────────── */

export function Group({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <section className="set-group">
      {label && <div className="set-group-label">{label}</div>}
      <div className="set-list">{children}</div>
    </section>
  );
}

/* ─── Row ───────────────────────────────────────────────────────── */

interface RowProps {
  icon?: ReactNode;
  label: string;
  /** Only for rows that would genuinely be ambiguous from the label alone. */
  hint?: string;
  /** The live value of this setting, shown right-aligned. */
  value?: ReactNode;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Replaces the chevron — e.g. a Switch on a row that toggles in place. */
  trailing?: ReactNode;
  /**
   * Set when the row itself is the switch (with a `presentational` Switch as `trailing`),
   * so screen readers announce it as an on/off control rather than a link.
   */
  switchState?: boolean;
}

export function Row({ icon, label, hint, value, onClick, danger, disabled, trailing, switchState }: RowProps) {
  const content = (
    <>
      {icon && <span className="set-row-icon">{icon}</span>}
      <span className="set-row-body">
        <span className="set-row-label">{label}</span>
        {hint && <span className="set-row-hint">{hint}</span>}
      </span>
      {value !== undefined && value !== null && <span className="set-row-value">{value}</span>}
      {trailing ?? (onClick && !danger ? <ChevronRight size={18} className="set-row-chevron" /> : null)}
    </>
  );

  const className = `set-row${danger ? ' set-row-danger' : ''}${onClick ? '' : ' set-row-static'}`;

  // A row with a control of its own (a switch) must not also be a button — that would
  // nest interactive elements and make the whole row a second, ambiguous hit target.
  if (!onClick) {
    return <div className={className}>{content}</div>;
  }

  return (
    <button
      type="button"
      className={className}
      onClick={onClick}
      disabled={disabled}
      role={switchState !== undefined ? 'switch' : undefined}
      aria-checked={switchState}
    >
      {content}
    </button>
  );
}

/* ─── Switch ────────────────────────────────────────────────────── */

interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Required: the switch carries no visible text of its own. */
  label: string;
  /**
   * Render as decoration only, with the surrounding Row acting as the control. Use when
   * the whole row toggles — a 46×28 switch is below the 44px tap-target floor, and on a
   * one-handed screen the row is the honest target.
   */
  presentational?: boolean;
}

export function Switch({ checked, onChange, disabled, label, presentational }: SwitchProps) {
  // Presentational switches render no input at all. They live inside a <button> row, and
  // a button may not contain interactive content — a nested input is invalid HTML, an
  // extra tab stop, and a second thing that could fire on one tap. The row owns the state;
  // this is just the picture of it.
  if (presentational) {
    return (
      <span className={`set-switch${checked ? ' on' : ''}`}>
        <span className="set-switch-track" />
        <span className="set-switch-thumb" />
      </span>
    );
  }

  return (
    <span className="set-switch">
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="set-switch-track" />
      <span className="set-switch-thumb" />
    </span>
  );
}

/* ─── Choice (radio-style, one visible option per row) ──────────── */

interface ChoiceProps {
  active: boolean;
  label: string;
  desc: string;
  onSelect: () => void;
}

export function Choice({ active, label, desc, onSelect }: ChoiceProps) {
  return (
    // role=radio (not aria-pressed) because these options are mutually exclusive — a
    // screen reader should say "2 of 2" rather than announcing two independent toggles.
    // Wrap a set of these in ChoiceGroup.
    <button
      type="button"
      role="radio"
      aria-checked={active}
      className={`set-choice${active ? ' active' : ''}`}
      onClick={onSelect}
    >
      <span className="set-choice-mark" />
      <span className="set-choice-body">
        <span className="set-choice-label">{label}</span>
        <span className="set-choice-desc">{desc}</span>
      </span>
    </button>
  );
}

/** Required wrapper for a set of <Choice> options, so they're announced as one group. */
export function ChoiceGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="radiogroup" aria-label={label}>
      {children}
    </div>
  );
}

/* ─── Status pill ───────────────────────────────────────────────── */

export function Pill({ tone, children }: { tone: 'live' | 'off'; children: ReactNode }) {
  return (
    <span className={`set-pill set-pill-${tone}`}>
      {tone === 'live' && <span className="set-pill-dot" />}
      {children}
    </span>
  );
}

/* ─── Detail screen shell ───────────────────────────────────────── */

interface DetailScreenProps {
  title: string;
  /**
   * Omit when the screen is a destination in its own right rather than one level down — the
   * Counter shell mounts the salary screen directly from a bottom-nav tab, where a back arrow
   * would have nowhere to go. Every existing caller passes it, so nothing changes for them.
   */
  onBack?: () => void;
  /** One plain sentence explaining the whole screen. */
  intro?: string;
  children: ReactNode;
}

export function DetailScreen({ title, onBack, intro, children }: DetailScreenProps) {
  return (
    <div className="set-detail animate-fade-in">
      <div className="set-detail-header">
        {onBack && (
          <button type="button" className="set-back" onClick={onBack} aria-label="Back to settings">
            <ArrowLeft size={20} />
          </button>
        )}
        <h2 className="set-detail-title">{title}</h2>
      </div>
      {intro && <p className="set-detail-intro">{intro}</p>}
      {children}
    </div>
  );
}

/* ─── Empty state ───────────────────────────────────────────────── */

export function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="set-empty">
      <div className="set-empty-title">{title}</div>
      <div className="set-empty-text">{text}</div>
    </div>
  );
}

/* ─── Notice ────────────────────────────────────────────────────── */

export function Notice({ icon, title, children }: { icon: ReactNode; title?: string; children: ReactNode }) {
  return (
    <div className="set-notice">
      {icon}
      <div>
        {title && <div className="set-notice-title">{title}</div>}
        <div>{children}</div>
      </div>
    </div>
  );
}

/* ─── Skeleton rows ─────────────────────────────────────────────── */

export function SkeletonRows({ count = 3 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="set-skeleton-row">
          <span className="skeleton-pulse" style={{ width: '20px', height: '20px', borderRadius: '6px' }} />
          <span className="skeleton-pulse skeleton-text" style={{ width: '45%', height: '0.875rem' }} />
        </div>
      ))}
    </>
  );
}
