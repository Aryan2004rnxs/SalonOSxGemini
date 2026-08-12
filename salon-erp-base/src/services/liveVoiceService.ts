/**
 * Gemini Live voice session — mic in, speech out, numbers from our own server.
 *
 * ── THE SHAPE ─────────────────────────────────────────────────────────────────────────────
 *
 *   this browser  ──audio──▶  Gemini Live      (direct, with a 2-minute ephemeral token)
 *   this browser  ◀─audio──   Gemini Live
 *   this browser  ──tool ──▶  our orchestrator (normal authenticated REST, under RLS)
 *
 * The audio never goes through Cloud Run: it runs min-instances 0, so proxying would pay a cold
 * start before the first word and hold one of twenty concurrency slots for the whole
 * conversation. But every figure the assistant says comes from a tool call that this file
 * forwards to the orchestrator with the user's Supabase JWT — so the model orchestrates the
 * conversation and never sources a digit.
 *
 * ── NO LONG-LIVED KEY REACHES THIS FILE ───────────────────────────────────────────────────
 *
 * `POST /api/ai/live-token` returns a single-use token that expires in two minutes, minted
 * server-side with the model, system instruction and tool declarations frozen into it. This
 * client cannot change the agent's instructions, cannot switch models, and cannot turn off
 * output transcription — which matters, because the transcription is what the digit linter
 * inspects. Compare NewWalkInPage's voice flow, which ships VITE_GEMINI_API_KEY in the bundle.
 *
 * ── AUDIO FORMATS ARE NOT NEGOTIABLE ──────────────────────────────────────────────────────
 *
 * Live wants 16-bit signed PCM, 16 kHz, mono, little-endian on the way in, and returns 24 kHz
 * on the way out. Browsers give you Float32 at the hardware rate (usually 48 kHz), so this file
 * downsamples and converts on capture, and plays output through a second AudioContext pinned to
 * 24 kHz. Getting either rate wrong does not error — it produces chipmunk audio or silence,
 * which is why both are stated as constants rather than inferred.
 */

import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { supabase } from '../lib/supabase';
import { lintSpokenNumbers, type DigitLintResult } from '../lib/digitLint';

const INPUT_SAMPLE_RATE = 16_000;
const OUTPUT_SAMPLE_RATE = 24_000;
/** ~64ms of audio per message. Small enough to feel responsive, large enough not to flood. */
const CAPTURE_CHUNK = 1024;

/**
 * How long to wait for the server to accept the session before giving up.
 *
 * Neither half of the handshake has a timeout of its own — `live.connect()` waits on the socket
 * upgrade indefinitely, and nothing at all waits for `setupComplete`. So a session Google simply
 * never answers used to leave the microphone hot and the UI on "Starting…" with no way out but
 * navigating away. Ten seconds is far longer than a handshake needs on a slow Indian mobile
 * connection and far shorter than the token's two-minute life.
 */
const SETUP_TIMEOUT_MS = 10_000;

export type VoiceState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error';

export interface VoiceCallbacks {
  onState: (state: VoiceState) => void;
  /** Partial or final transcript of what the USER said. */
  onUserTranscript: (text: string, final: boolean) => void;
  /** Partial or final transcript of what the ASSISTANT said. */
  onAssistantTranscript: (text: string, final: boolean) => void;
  /** A tool result arrived — render its card. This is the authoritative copy of the numbers. */
  onToolResult: (name: string, result: Record<string, unknown>) => void;
  /**
   * The assistant spoke a number that is not in any tool payload from this turn.
   * The caller must surface the authoritative figures rather than trusting the audio.
   */
  onNumberMismatch: (lint: DigitLintResult) => void;
  onError: (message: string) => void;
  /**
   * How many voice sessions this person has used today, out of how many.
   *
   * Fired once per session, as soon as the server has admitted it. Voice is six a day on the
   * Full plan and three on Counter, which is few enough that running out has to be foreseeable
   * — until this existed the cap was completely invisible right up to the tap it refused.
   */
  onQuota?: (usedToday: number, perDay: number) => void;
  onClosed: () => void;
}

export interface LiveTokenResponse {
  token: string;
  model: string;
  max_session_seconds: number;
  sessions_used_today?: number;
  sessions_per_day?: number;
  /**
   * The ledger row this session was metered against, so a session that never starts can be
   * handed back. Null on a server older than migration 038 — see releaseLiveSession.
   */
  session_id?: string | null;
}

function baseUrl(): string {
  const url = (import.meta.env.VITE_ORCHESTRATOR_URL as string | undefined)?.replace(/\/+$/, '');
  if (!url) throw new Error('NOT_CONFIGURED');
  return url;
}

/** Read fresh each call — a cached token is the one that has just expired. */
async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('NOT_AUTHENTICATED');
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

/**
 * Ask the orchestrator for permission and a credential.
 *
 * Admission (the daily cap, enforced in Postgres) happens server-side before the token is
 * minted, so a 429 here means the user is over their limit and no usable credential exists.
 */
export async function requestLiveToken(): Promise<LiveTokenResponse> {
  const res = await fetch(`${baseUrl()}/api/ai/live-token`, {
    method: 'POST',
    headers: await authHeaders(),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    // The server writes these messages for a salon employee, so prefer it over a status code.
    throw new Error(body?.detail?.message || 'Voice is not available right now.');
  }
  return res.json();
}

/**
 * Tell the server this session never actually began, so it does not count.
 *
 * The daily cap is spent when the token is minted, which has to happen before the browser can
 * connect — otherwise a user over their limit would be handed a working credential. Everything
 * that fails after that point (Gemini refusing the setup, a declined microphone prompt, a dead
 * connection) therefore costs a session that Google was never asked to bill.
 *
 * At three a day on the Counter plan, that is why a voice feature which fails for ANY reason
 * announces itself as "you've reached today's voice limit" — a message about billing, for a bug
 * about audio. This is the correction, and this file is the only place that knows a session did
 * not start.
 *
 * Best-effort by construction: never throws, never awaited for its answer, and a 404 from a
 * revision deployed before the endpoint existed is indistinguishable from success here. Failing
 * to get a slot back must not add a second error on top of the one being reported.
 */
export async function releaseLiveSession(sessionId: string | null | undefined): Promise<void> {
  if (!sessionId) return;
  try {
    await fetch(`${baseUrl()}/api/ai/live-session/release`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ session_id: sessionId }),
    });
  } catch {
    /* Offline, or an older revision. The slot stays spent; the real error is already on screen. */
  }
}

/**
 * Turn a WebSocket close into a sentence, WITHOUT throwing away what the server said.
 *
 * This function is the whole reason the reported fault was undiagnosable. `onclose` used to be
 * `() => this.cleanup()`, so the code and reason on every refusal — the only place Gemini
 * explains itself when it rejects a session's setup — went straight in the bin. What the user saw
 * was Listening… and then the mic again, four or five times, with nothing anywhere to read.
 *
 * So Google's raw reason is appended verbatim rather than being translated into something
 * friendlier. It is not for the salon owner; it is for whoever they show the screen to, and it
 * turns the next single tap into a diagnosis instead of another guess.
 */
function describeClose(code: number, reason: string, started: boolean): string {
  const raw = (reason || '').trim();
  const detail = raw ? ` Google said: ${raw}` : '';

  // A session that WAS running and then ended is a different event from one that never began.
  if (started) {
    return `The voice connection closed before it finished.${detail} Tap the mic to carry on.`;
  }

  switch (code) {
    // 1007 invalid payload / 1008 policy violation / 1011 server error. This is the band Live
    // uses to reject a setup: an unavailable model, constraints the key may not use, a token
    // past its start window, a project without Live access.
    case 1007:
    case 1008:
    case 1011:
      return raw
        ? `Google refused the voice session: ${raw}`
        : `Google refused the voice session (code ${code}) without saying why.`;
    // No close frame at all — the socket died at the network layer. A corporate or ISP proxy
    // blocking WebSockets looks exactly like this, and so does a phone losing signal.
    case 1006:
      return `Voice could not reach Google — the connection was cut before it started.${detail}`;
    case 1002:
    case 1003:
      return `Voice could not start: the server rejected the connection (code ${code}).${detail}`;
    // 1000 here means a clean close before setupComplete, which should not happen and is worth
    // saying plainly rather than dressing up.
    default:
      return `Voice closed before it could start (code ${code}).${detail}`;
  }
}

async function runToolOnServer(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl()}/api/ai/tool`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ name, args }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    // Returned to the MODEL as a tool result, not thrown: a refused tool ("team pay is
    // owner-only") is a legitimate answer the assistant should relay, not a broken session.
    return { ok: false, reason: body?.detail?.reason ?? 'tool_failed', message: body?.detail?.message ?? 'That lookup failed.' };
  }
  return (body?.result ?? {}) as Record<string, unknown>;
}

/** base64 → ArrayBuffer, for the PCM the model sends back. */
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/**
 * Float32 at the device rate → 16-bit PCM at 16 kHz.
 *
 * Nearest-neighbour decimation rather than a proper resampling filter. That aliases, and for
 * music it would be audibly wrong — but this is speech into a speech recogniser, the ratio is
 * usually an integer 3:1 (48k→16k), and the alternative is shipping a filter bank to a phone
 * on a 2G connection. Revisit only if transcription accuracy turns out to be the weak link.
 */
function toPcm16(input: Float32Array, fromRate: number): Uint8Array {
  const ratio = fromRate / INPUT_SAMPLE_RATE;
  const outLength = Math.floor(input.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const s = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

export class LiveVoiceSession {
  private session: Session | null = null;
  private micStream: MediaStream | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;

  /** When the next queued chunk should start, in outputCtx time. */
  private playCursor = 0;
  private activeSources: AudioBufferSourceNode[] = [];

  private hardStopTimer: number | null = null;
  /** Server-supplied conversation ceiling, in seconds. Armed once the session is accepted. */
  private ceilingSeconds = 45;
  private closed = false;

  /**
   * Has the SERVER accepted this session?
   *
   * An open socket is not an accepted session. The setup message — model, locked constraints,
   * tool declarations — is validated after the upgrade, and Live answers with `setupComplete` or
   * closes. This flag is what separates the two, and everything downstream keys off it: 'listening'
   * is not shown until it is set, and a close before it is set means nothing was billed and the
   * quota slot is owed back.
   */
  private ready = false;
  /** The ledger row to hand back if this session never becomes ready. */
  private sessionId: string | null = null;
  /** Today's session count as of admission, reported once the session is actually accepted. */
  private quota: { used: number; perDay: number } | null = null;
  private setupTimer: number | null = null;
  /**
   * Whether a message has already been shown to the user. Keeps cleanup() from resetting the mic
   * to its neutral 'idle' look over the top of an explanation they have not read yet.
   */
  private errored = false;

  /** Tool payloads from the current turn — what the digit linter checks the speech against. */
  private turnPayloads: unknown[] = [];
  private assistantTurnText = '';

  private cb: VoiceCallbacks;

  // Written out rather than a constructor parameter property: tsconfig sets
  // `erasableSyntaxOnly`, which rejects that syntax because it emits runtime code.
  constructor(cb: VoiceCallbacks) {
    this.cb = cb;
  }

  async start(): Promise<void> {
    this.cb.onState('connecting');

    // Built here — synchronously, still inside the tap that called this — rather than lazily on
    // the first chunk of audio. An AudioContext created without a recent user gesture starts
    // suspended, and a suspended context does not error: it accepts every buffer, schedules them
    // against a clock that is not running, and plays nothing. The reply would arrive, be decoded,
    // be queued, and be silent.
    this.ensureOutputContext();

    let creds: LiveTokenResponse;
    try {
      creds = await requestLiveToken();
    } catch (err) {
      this.fail(err instanceof Error ? err.message : 'Voice is not available.');
      this.cleanup();
      return;
    }

    this.sessionId = creds.session_id ?? null;
    // Held rather than reported now. The count the server returns includes THIS session, and this
    // session is given back if it never starts — so announcing it here would tell someone they
    // have two left when they still have three.
    if (typeof creds.sessions_used_today === 'number' && typeof creds.sessions_per_day === 'number') {
      this.quota = { used: creds.sessions_used_today, perDay: creds.sessions_per_day };
    }

    // A hard ceiling that does not depend on the user, the model, or a callback firing. Live
    // audio bills per second and this is a ₹199/month plan — a phone left face-up on the
    // counter must not be able to hold a session open. Armed in onSetupComplete, because the
    // ceiling is on the CONVERSATION and a slow handshake should not eat into it.
    //
    // The fallback is 45 to match live.py's MAX_SESSION_SECONDS. It used to be 180, which is the
    // value that cap was LOWERED FROM: Live re-bills the whole session context on every turn, so
    // 180s is ~₹2.50 a session against ~₹1.20 at 45s — not 4× the seconds, worse. A response that
    // arrives without the field (an older revision, a proxy that strips it, a 0) would have
    // silently quadrupled the ceiling on the one path whose whole job is to bound it.
    this.ceilingSeconds = creds.max_session_seconds || 45;

    // Asked for AFTER the token, so a user who is over their daily cap is never prompted for
    // microphone permission they cannot use. The price of that order is that a human-paced prompt
    // now sits between being admitted and connecting — which is why the session has to be handed
    // back when the answer is no, and why live.py's start window is 2 minutes rather than 1.
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch {
      this.releaseUnstarted();
      this.fail('Microphone access is needed for voice. You can still type your question.');
      this.cleanup();
      return;
    }

    // Armed BEFORE connecting, so it covers the socket upgrade as well as the setup exchange.
    // connect() only settles once the socket is open, so a stalled upgrade would otherwise be
    // unbounded — see the note on SETUP_TIMEOUT_MS.
    this.setupTimer = window.setTimeout(() => {
      if (this.ready || this.closed) return;
      console.error('[voice] no setupComplete within %dms', SETUP_TIMEOUT_MS);
      this.releaseUnstarted();
      this.fail('Voice didn’t start — Google didn’t answer. Tap the mic to try again.');
      this.stop();
    }, SETUP_TIMEOUT_MS);

    try {
      // The ephemeral token goes in the apiKey slot — that is how the SDK expects it, and it is
      // why nothing long-lived has to exist in this bundle.
      const ai = new GoogleGenAI({ apiKey: creds.token, httpOptions: { apiVersion: 'v1alpha' } });

      this.session = await ai.live.connect({
        model: creds.model,
        // Config is validated against the constraints baked into the token server-side, so
        // this is a declaration of intent, not the security boundary. Anything here that
        // contradicts the token is refused by the service rather than honoured.
        config: { responseModalities: [Modality.AUDIO] },
        callbacks: {
          // The socket is open and the setup message has been sent. That is NOT an accepted
          // session — it means the token was accepted at the transport layer, nothing more. The
          // model, the locked constraints and the tool declarations are validated afterwards, and
          // the answer is either a `setupComplete` message or a close.
          //
          // This used to start the microphone and show "Listening…" right here, which is why a
          // refused session was indistinguishable from a working one: the user was told to speak
          // into a session the server had already declined, and then dropped back to the mic with
          // nothing explaining it. Both now wait for onSetupComplete.
          onopen: () => { console.info('[voice] socket open; awaiting setupComplete'); },
          onmessage: (msg: LiveServerMessage) => void this.handleMessage(msg),
          onerror: (e: ErrorEvent) => {
            // Logged as well as shown: an ErrorEvent on a WebSocket usually carries no message at
            // all, and the close frame that follows is where the reason actually lives.
            console.error('[voice] socket error', e);
            this.fail(e?.message || 'The voice connection dropped. You can still type.');
          },
          onclose: (e: CloseEvent) => this.handleServerClose(e),
        },
      });
    } catch (err) {
      console.error('[voice] live.connect threw', err);
      this.releaseUnstarted();
      this.fail(err instanceof Error ? err.message : 'Voice could not start.');
      this.cleanup();
      return;
    }

    // The setup timeout can fire while connect() is still pending, since that promise does not
    // settle until the socket opens. Close the session we have just been handed rather than
    // leaving an orphaned socket open with nothing reading from it.
    if (this.closed) {
      try { this.session.close(); } catch { /* already gone */ }
      this.session = null;
    }
  }

  /** One place that decides what the user is told AND that they have been told something. */
  private fail(message: string): void {
    this.errored = true;
    this.cb.onState('error');
    this.cb.onError(message);
  }

  /**
   * Hand the metered session back, exactly once.
   *
   * Guarded by clearing `sessionId` because a failure rarely arrives alone: a refused setup
   * produces an error event, a close event, and sometimes a timeout, and each of those paths
   * legitimately wants to give the slot back. Migration 038 makes a repeat release harmless
   * anyway; this keeps it from being three HTTP requests.
   */
  private releaseUnstarted(): void {
    if (!this.sessionId) return;
    const id = this.sessionId;
    this.sessionId = null;
    void releaseLiveSession(id);
  }

  /**
   * The server has accepted the session. This — not the socket opening — is where a voice
   * conversation actually begins.
   */
  private onSetupComplete(): void {
    if (this.ready || this.closed) return;
    this.ready = true;

    if (this.setupTimer !== null) {
      clearTimeout(this.setupTimer);
      this.setupTimer = null;
    }

    // The slot has now been used for what it was claimed for, so it is no longer owed back — and
    // only now is the count the server gave us true.
    this.sessionId = null;
    if (this.quota) this.cb.onQuota?.(this.quota.used, this.quota.perDay);

    this.beginCapture();
    this.cb.onState('listening');

    this.hardStopTimer = window.setTimeout(
      // Says "seconds" because it is seconds. "A few minutes" was written when the cap was 180
      // and now reads as a bug to anyone whose mic cuts out at 45.
      () => this.stop(`Voice stops after ${this.ceilingSeconds} seconds. Tap the mic to carry on.`),
      this.ceilingSeconds * 1000
    );
  }

  /**
   * The server closed the socket. The reason it gives here is the ONLY explanation Live offers
   * when it refuses a session, and it used to be discarded — `onclose: () => this.cleanup()`.
   *
   * That single line is why the reported fault could not be diagnosed from either the screen or
   * the console: connecting, listening, back to the mic, five times over, with the one sentence
   * naming the cause thrown away each time.
   */
  private handleServerClose(e: CloseEvent): void {
    // Our own stop() already tore down and has said whatever needed saying.
    if (this.closed) return;

    const code = e?.code ?? 0;
    const reason = e?.reason ?? '';
    console.error('[voice] Live session closed', {
      code,
      reason,
      wasClean: e?.wasClean,
      acceptedByServer: this.ready,
    });

    if (!this.ready) {
      // Never accepted, so Google billed nothing and the daily slot is owed back.
      this.releaseUnstarted();
      this.fail(describeClose(code, reason, false));
    } else if (code !== 1000) {
      this.fail(describeClose(code, reason, true));
    }

    this.cleanup();
  }

  /* ── Capture ──────────────────────────────────────────────────────────────────────────── */

  private beginCapture(): void {
    if (!this.micStream) return;

    // Not pinned to 16 kHz: forcing a rate the hardware does not support fails on some Android
    // devices. Take whatever the device gives and downsample in toPcm16.
    this.inputCtx = new AudioContext();
    // A suspended input context does not fire onaudioprocess, so the session would look connected
    // and send no audio at all. Cheap insurance on a path where the failure is silence.
    void this.inputCtx.resume().catch(() => {});
    this.sourceNode = this.inputCtx.createMediaStreamSource(this.micStream);

    // ScriptProcessorNode is deprecated in favour of AudioWorklet, and this is a deliberate
    // choice to use it anyway: an AudioWorklet needs a separately-served module file, which in
    // a service-worker-cached PWA is one more asset that can go stale independently of the
    // bundle that expects it. The node is doing a 1024-sample copy, not DSP, so the main-thread
    // cost is negligible; revisit if profiling on a low-end phone says otherwise.
    this.processor = this.inputCtx.createScriptProcessor(CAPTURE_CHUNK, 1, 1);
    this.processor.onaudioprocess = e => {
      if (!this.session || this.closed) return;
      const pcm = toPcm16(e.inputBuffer.getChannelData(0), this.inputCtx!.sampleRate);
      try {
        this.session.sendRealtimeInput({
          audio: { data: bytesToB64(pcm), mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}` },
        });
      } catch {
        /* A dropped chunk mid-sentence is not worth tearing the session down for. */
      }
    };

    this.sourceNode.connect(this.processor);
    // Connected to destination because some browsers will not run a ScriptProcessor that has
    // no downstream node. The mic is not audible: onaudioprocess never writes outputBuffer,
    // so what reaches the speakers is silence.
    this.processor.connect(this.inputCtx.destination);
  }

  /* ── Messages ─────────────────────────────────────────────────────────────────────────── */

  private async handleMessage(msg: LiveServerMessage): Promise<void> {
    if (this.closed) return;

    // The server's acceptance of the setup — model, locked constraints, tool declarations. This is
    // the message whose ABSENCE was the whole bug: nothing waited for it, so a session the server
    // refused was presented as one that was listening.
    if (msg.setupComplete) {
      console.info('[voice] setupComplete — session accepted');
      this.onSetupComplete();
      return;
    }

    // "Server will disconnect soon" — the only warning Live gives before ending a session itself.
    // Logged rather than shown: the close that follows is what the user needs to read, and this
    // is what tells whoever is debugging that the end was the server's decision.
    if (msg.goAway) console.warn('[voice] server sent goAway', msg.goAway);

    const content = msg.serverContent;

    if (content?.inputTranscription?.text) {
      this.cb.onUserTranscript(content.inputTranscription.text, false);
    }

    if (content?.outputTranscription?.text) {
      this.assistantTurnText += content.outputTranscription.text;
      this.cb.onAssistantTranscript(this.assistantTurnText, false);
    }

    for (const part of content?.modelTurn?.parts ?? []) {
      const audio = part.inlineData?.data;
      if (audio) {
        this.cb.onState('speaking');
        this.enqueueAudio(audio);
      }
    }

    // The model wants a number. It comes from our server, under this user's RLS — never from
    // the model's own knowledge, and never from this client's memory.
    if (msg.toolCall?.functionCalls?.length) {
      this.cb.onState('thinking');
      const responses = [];
      for (const call of msg.toolCall.functionCalls) {
        const result = await runToolOnServer(call.name ?? '', (call.args ?? {}) as Record<string, unknown>);
        this.turnPayloads.push(result);
        this.cb.onToolResult(call.name ?? '', result);
        responses.push({ id: call.id, name: call.name, response: result });
      }
      try {
        this.session?.sendToolResponse({ functionResponses: responses });
      } catch {
        this.cb.onError('That lookup could not be sent back. Try asking again.');
      }
    }

    // Barge-in: the user started talking over the answer, so drop whatever is still queued
    // rather than letting the assistant finish a sentence nobody is listening to.
    if (content?.interrupted) {
      this.stopPlayback();
      this.cb.onState('listening');
    }

    if (content?.turnComplete) {
      this.cb.onAssistantTranscript(this.assistantTurnText, true);
      this.auditSpokenNumbers();
      this.assistantTurnText = '';
      this.turnPayloads = [];
      this.cb.onState('listening');
    }
  }

  /**
   * The check that makes Live defensible on a pay screen.
   *
   * Compares the digits actually spoken (from output transcription) against every tool payload
   * this turn was built from. It cannot un-say a wrong figure — the audio has been heard by the
   * time the transcript is complete — but it makes the divergence visible instead of silent, so
   * the UI can put the authoritative numbers on screen and say which to trust.
   */
  private auditSpokenNumbers(): void {
    if (!this.assistantTurnText) return;
    const lint = lintSpokenNumbers(this.assistantTurnText, this.turnPayloads);
    if (!lint.ok) {
      console.warn('[voice] spoken numbers not present in tool payload', lint);
      this.cb.onNumberMismatch(lint);
    }
  }

  /* ── Playback ─────────────────────────────────────────────────────────────────────────── */

  /**
   * The context the assistant's voice comes out of.
   *
   * Two things about it are load-bearing, and neither of them errors when wrong:
   *
   *   1. WHEN it is created. This ran lazily on the first chunk of audio, which is several seconds
   *      and several awaits after the tap. Mobile browsers only let an AudioContext start in the
   *      running state if there has been a recent user gesture, so it was being created suspended
   *      — and a suspended context accepts buffers, schedules them against a clock that is not
   *      advancing, and is silent. Called from start() now, in the same turn as the tap.
   *   2. ITS RATE. Pinned to the model's 24 kHz. Letting the context pick its own default would
   *      play 24 kHz audio as though it were 48 kHz: recognisable speech, at twice the pitch and
   *      half the length.
   *
   * resume() is called unconditionally because the state can also flip back to suspended later —
   * the browser tab going to the background is enough — and resuming an already-running context
   * is a no-op.
   */
  private ensureOutputContext(): void {
    if (this.closed) return;
    if (!this.outputCtx) {
      this.outputCtx = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
      this.playCursor = this.outputCtx.currentTime;
    }
    if (this.outputCtx.state === 'suspended') {
      void this.outputCtx.resume().catch(() => {
        // Nothing useful to do here, but it must not be invisible: this is the one failure mode
        // where everything else works and the salon simply hears nothing.
        console.warn('[voice] audio output stayed suspended — the reply will be silent');
      });
    }
  }

  /**
   * Queue one chunk of 24 kHz PCM.
   *
   * Scheduled against a running cursor rather than played on arrival: chunks land in bursts
   * over the network, and `start()`-ing each one immediately produces overlapping, stuttering
   * speech. The cursor is nudged forward to `currentTime` whenever it falls behind, which is
   * what recovers cleanly after a network stall.
   */
  private enqueueAudio(b64: string): void {
    if (this.closed) return;
    // Normally already built by start(), inside the tap. Kept as a fallback rather than an
    // assertion because arriving audio with nowhere to play it is worth recovering from.
    this.ensureOutputContext();
    if (!this.outputCtx) return;

    const bytes = b64ToBytes(b64);
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    const buffer = this.outputCtx.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 0x8000;

    const src = this.outputCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.outputCtx.destination);

    this.playCursor = Math.max(this.playCursor, this.outputCtx.currentTime);
    src.start(this.playCursor);
    this.playCursor += buffer.duration;

    this.activeSources.push(src);
    src.onended = () => {
      this.activeSources = this.activeSources.filter(s => s !== src);
    };
  }

  private stopPlayback(): void {
    for (const src of this.activeSources) {
      try { src.stop(); } catch { /* already ended */ }
    }
    this.activeSources = [];
    if (this.outputCtx) this.playCursor = this.outputCtx.currentTime;
  }

  /* ── Teardown ─────────────────────────────────────────────────────────────────────────── */

  stop(message?: string): void {
    if (message) this.cb.onError(message);
    try { this.session?.close(); } catch { /* already gone */ }
    this.cleanup();
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;

    if (this.hardStopTimer !== null) {
      clearTimeout(this.hardStopTimer);
      this.hardStopTimer = null;
    }
    if (this.setupTimer !== null) {
      clearTimeout(this.setupTimer);
      this.setupTimer = null;
    }

    // Covers the teardown paths that are not a server close — the user tapping stop, or the screen
    // unmounting, before the session was ever accepted. Cheap to call and a no-op once the slot has
    // been used or already returned.
    this.releaseUnstarted();

    this.stopPlayback();

    // Order matters: disconnect the graph before stopping the tracks, or onaudioprocess can
    // fire once more against a dead stream.
    try { this.processor?.disconnect(); } catch { /* not connected */ }
    try { this.sourceNode?.disconnect(); } catch { /* not connected */ }
    if (this.processor) this.processor.onaudioprocess = null;

    // Releasing the tracks is what turns the browser's recording indicator off. Leaving a
    // salon phone showing "microphone in use" after a session is a trust problem, not a leak.
    for (const track of this.micStream?.getTracks() ?? []) track.stop();

    void this.inputCtx?.close().catch(() => {});
    void this.outputCtx?.close().catch(() => {});

    this.session = null;
    this.micStream = null;
    this.inputCtx = null;
    this.outputCtx = null;
    this.processor = null;
    this.sourceNode = null;

    // Only reset the mic to its neutral look if nothing has been said to the user. Reporting
    // "Voice closed before it could start (code 1007)" and then immediately painting the button as
    // though nothing happened is how the original bug managed to be silent: the state machine
    // returned to idle and took the explanation with it.
    if (!this.errored) this.cb.onState('idle');
    this.cb.onClosed();
  }
}
