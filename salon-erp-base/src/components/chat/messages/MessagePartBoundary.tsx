import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  failed: boolean;
}

/**
 * Containment for one message's render, so a malformed part degrades to a notice
 * instead of taking the app down.
 *
 * This exists because of an actual outage-shaped bug: a `kind: "derivation"` card
 * that carried the title/rows shape threw inside DerivationCard, React unmounted
 * the root, and the whole PWA went white — no thread list, no composer, no way to
 * scroll past the bad message. The person could not even ask a different question,
 * because the offending card was replayed from history on every reload.
 *
 * MessageRenderer's shape guards fix that specific card. This fixes the CLASS of
 * failure: a card kind is an open, growing set (doc 09 §3) written by tools that
 * ship on a different cadence than this bundle, and a service-worker-cached client
 * can be days behind the orchestrator. "Never crash" cannot rest on every future
 * tool getting its payload right; it needs a floor. Per-MESSAGE granularity is
 * deliberate — the blast radius of a bad part is that one bubble, and the rest of
 * the thread stays readable.
 *
 * A class component because getDerivedStateFromError/componentDidCatch have no
 * hook equivalent in React 19 — this is the one place a class is still required.
 */
export default class MessagePartBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Loud in the console, silent on screen. A malformed part is a backend contract
    // bug and needs to be diagnosable from a user's device, but the person reading
    // the thread can do nothing about it.
    console.error('[chat] a message part failed to render', error, info.componentStack);
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="ai-part-error">
          <AlertTriangle size={14} />
          <span>This card couldn&apos;t be displayed. Ask again and I&apos;ll rephrase the answer.</span>
        </div>
      );
    }
    return this.props.children;
  }
}
