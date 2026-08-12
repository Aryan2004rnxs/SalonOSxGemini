import { useState, useRef, useEffect, useCallback } from 'react';
import { Mic, Square, AlertCircle, Loader2 } from 'lucide-react';
import { LiveVoiceSession, type VoiceState } from '../../services/liveVoiceService';
import type { DigitLintResult } from '../../lib/digitLint';
import './voice.css';

/**
 * Tap-to-talk, with the answer on screen while it is being spoken.
 *
 * ── THE SCREEN IS AUTHORITATIVE, THE AUDIO IS A CONVENIENCE ───────────────────────────────
 *
 * Both happen at once, which is what was asked for — but they are not equal. The card is
 * rendered from the tool payload; the speech is the model's rendering of it. When the digit
 * linter finds the assistant said a number that is not in the payload, this component says so
 * out loud in the UI rather than hiding it: a stylist who heard a wrong figure needs to know
 * which one to believe, and silence would leave them believing the wrong one.
 *
 * ── AUTOPLAY ──────────────────────────────────────────────────────────────────────────────
 *
 * The session only ever starts from a tap, which is the user gesture mobile browsers require
 * before an AudioContext may produce sound. That is not incidental — an auto-starting voice
 * session would be both blocked and rude.
 */

interface Props {
  /** A tool result arrived; the parent renders its card. Same payload the linter checks. */
  onToolResult?: (name: string, result: Record<string, unknown>) => void;
}

const HINTS: Record<VoiceState, string> = {
  idle: 'Tap and ask — in English, हिंदी or मराठी',
  connecting: 'Starting…',
  listening: 'Listening…',
  thinking: 'Looking it up…',
  speaking: 'Answering…',
  error: '',
};

/**
 * How many voice questions are left today, said in a way that is worth reading.
 *
 * The daily allowance is small — six on the Full plan, three on Counter — and it used to be
 * completely invisible until the tap that got refused, which is why running out felt like an
 * unrelated fault appearing out of nowhere. Returns null when there is nothing useful to say:
 * an unlimited plan, or a count the server did not send.
 */
function quotaLine(used: number, perDay: number): { text: string; low: boolean } | null {
  if (perDay < 0) return null;
  const left = Math.max(perDay - used, 0);
  if (left === 0) return { text: 'That was your last voice question today', low: true };
  if (left === 1) return { text: 'One more voice question today', low: true };
  return { text: `${left} of ${perDay} voice questions left today`, low: false };
}

export default function VoiceBar({ onToolResult }: Props) {
  const [state, setState] = useState<VoiceState>('idle');
  const [userText, setUserText] = useState('');
  const [replyText, setReplyText] = useState('');
  const [error, setError] = useState('');
  const [quota, setQuota] = useState<{ text: string; low: boolean } | null>(null);
  const [mismatch, setMismatch] = useState<DigitLintResult | null>(null);

  const sessionRef = useRef<LiveVoiceSession | null>(null);

  // A live microphone must not outlive the screen that opened it.
  useEffect(() => () => sessionRef.current?.stop(), []);

  const start = useCallback(async () => {
    setError('');
    setMismatch(null);
    setUserText('');
    setReplyText('');

    const session = new LiveVoiceSession({
      onState: setState,
      onUserTranscript: text => setUserText(text),
      onAssistantTranscript: text => setReplyText(text),
      onToolResult: (name, result) => onToolResult?.(name, result),
      onNumberMismatch: setMismatch,
      onError: setError,
      onQuota: (used, perDay) => setQuota(quotaLine(used, perDay)),
      onClosed: () => { sessionRef.current = null; },
    });

    sessionRef.current = session;
    await session.start();
  }, [onToolResult]);

  const stop = useCallback(() => sessionRef.current?.stop(), []);

  const active = state !== 'idle' && state !== 'error';

  return (
    <div className="vb">
      {/* Live captions. Shown while speaking, not after: someone who mishears "chaar" as
          "chaalis" needs to be able to check it against text in the moment. */}
      {(userText || replyText) && (
        <div className="vb-captions">
          {userText && <div className="vb-caption vb-caption-user">{userText}</div>}
          {replyText && <div className="vb-caption vb-caption-reply">{replyText}</div>}
        </div>
      )}

      {mismatch && (
        <div className="vb-mismatch">
          <AlertCircle size={15} />
          <span>
            Some figures spoken aloud didn't match the recorded numbers. <strong>Trust the
            figures shown on screen</strong>, not what you heard.
          </span>
        </div>
      )}

      {error && (
        <div className="vb-error">
          <AlertCircle size={15} />
          <span>{error}</span>
        </div>
      )}

      <div className="vb-control">
        <button
          type="button"
          className={`vb-mic ${active ? 'vb-mic-live' : ''} vb-mic-${state}`}
          onClick={active ? stop : start}
          aria-label={active ? 'Stop voice' : 'Ask by voice'}
        >
          {state === 'connecting' ? (
            <Loader2 size={24} className="vb-spin" />
          ) : active ? (
            <Square size={20} />
          ) : (
            <Mic size={24} />
          )}
          {/* Two rings rather than one so "listening" and "answering" are distinguishable
              across the room, without reading the label. */}
          {(state === 'listening' || state === 'speaking') && (
            <>
              <span className="vb-ring" />
              <span className="vb-ring vb-ring-delayed" />
            </>
          )}
        </button>

        {HINTS[state] && <div className="vb-hint">{HINTS[state]}</div>}

        {/* Only ever shown once a session has been admitted, which is the first moment the count
            is known — and the moment it starts mattering. */}
        {quota && (
          <div className={`vb-quota ${quota.low ? 'vb-quota-low' : ''}`}>{quota.text}</div>
        )}
      </div>
    </div>
  );
}
