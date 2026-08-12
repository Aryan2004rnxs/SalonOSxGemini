/**
 * Gemini Live voice session — mic in, speech out, every number from our own server.
 *
 * ── THE SHAPE, AND WHY IT CHANGED ─────────────────────────────────────────────────────────
 *
 *   this browser  ◀──── one WebSocket ────▶  our orchestrator  ◀──── Vertex Live ────▶  Gemini
 *
 * It used to be this browser talking straight to Gemini with a two-minute ephemeral token, plus
 * REST calls back to the orchestrator for each tool. That kept Cloud Run out of the audio path,
 * which was cheaper — and it stopped working, because ephemeral tokens only exist on the Gemini
 * Developer API and that account had no credit on it. Every session was refused with a close
 * frame this file was the only party ever to see. gemini-orchestrator/app/live.py's module
 * docstring has the full account.
 *
 * What this file lost in the move is worth stating plainly, because it is most of the file:
 *
 *   - No credential of any kind. Not even a short-lived one. The socket is authenticated with the
 *     user's ordinary Supabase JWT, the same one every other request carries.
 *   - No model name, no system instruction, no tool declarations. They are not in this bundle and
 *     not on the wire. There is nothing here to tamper with, rather than a locked token that made
 *     tampering fail.
 *   - No tool execution. The server runs tools in-process during the session and sends the payload
 *     down, so a tool call is no longer a round trip from a phone on a 2G connection.
 *   - No session-length timer that matters. The 45-second cap is a deadline in the server now.
 *     The timer below is a backstop for a wedged socket, not the enforcement.
 *
 * ── AUDIO FORMATS ARE NOT NEGOTIABLE ──────────────────────────────────────────────────────
 *
 * Live wants 16-bit signed PCM, 16 kHz, mono, little-endian on the way in, and returns 24 kHz on
 * the way out. Browsers give you Float32 at the hardware rate (usually 48 kHz), so this file
 * downsamples and converts on capture, and plays output through a second AudioContext pinned to
 * 24 kHz. Getting either rate wrong does not error — it produces chipmunk audio or silence, which
 * is why both are stated as constants rather than inferred.
 *
 * Audio travels as RAW BINARY FRAMES in both directions. The old protocol base64'd it because
 * Gemini's JSON API required that; ours does not, and base64 costs a third more bytes plus an
 * encode/decode pass every 64 ms on the exact device that can least afford one.
 */

import { supabase } from '../lib/supabase';
import { lintSpokenNumbers, type DigitLintResult } from '../lib/digitLint';

const INPUT_SAMPLE_RATE = 16_000;
const OUTPUT_SAMPLE_RATE = 24_000;
/** ~64ms of audio per message. Small enough to feel responsive, large enough not to flood. */
const CAPTURE_CHUNK = 1024;

/**
 * How long to wait for the server to accept the session before giving up.
 *
 * Twenty seconds, up from ten, and the increase is a direct cost of proxying. This timer now
 * covers three things instead of one: the WebSocket upgrade to Cloud Run, a possible COLD START
 * (the service runs at --min-instances 0 and imports the whole ADK), and only then the Vertex
 * handshake. The server has its own ten-second limit on that last part, but its clock does not
 * start until the request has reached the app — so ten here would fail sessions that were about
 * to succeed.
 *
 * Twenty seconds of "Starting…" is genuinely bad, and the fix is --min-instances 1 rather than a
 * shorter timeout. Until someone decides to pay for that, a slow start beats a false failure.
 */
const SETUP_TIMEOUT_MS = 20_000;

/**
 * Stop sending audio when this much is already queued in the socket, ~3 seconds' worth.
 *
 * New concern, and one the old shape did not have: audio now crosses OUR uplink to Cloud Run. On
 * a congested mobile connection `send()` never blocks and never fails — it just buffers, and the
 * conversation drifts further behind real time with every chunk, forever. Dropping chunks keeps
 * latency bounded, which for speech is the right trade: a listener notices a two-second delay far
 * more than a clipped syllable.
 */
const MAX_BUFFERED_BYTES = 96 * 1024;

/** Must match main.py's _WS_PROTOCOL exactly, and the server must echo it or browsers refuse. */
const WS_PROTOCOL = 'hivance.v1';
/** Must match main.py's _WS_JWT_PREFIX. */
const WS_JWT_PREFIX = 'jwt.';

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
   * Fired once per session, as soon as the conversation is actually live. Voice is six a day on
   * the Full plan and three on Counter, which is few enough that running out has to be foreseeable
   * — until this existed the cap was completely invisible right up to the tap it refused.
   */
  onQuota?: (usedToday: number, perDay: number) => void;
  onClosed: () => void;
}

/** Server → client control frames. See app/live.py's wire-format note. */
interface ServerFrame {
  type: string;
  message?: string;
  reason?: string;
  text?: string;
  name?: string;
  result?: Record<string, unknown>;
  max_session_seconds?: number;
  sessions_used_today?: number | null;
  sessions_per_day?: number | null;
}

function baseUrl(): string {
  const url = (import.meta.env.VITE_ORCHESTRATOR_URL as string | undefined)?.replace(/\/+$/, '');
  if (!url) throw new Error('NOT_CONFIGURED');
  return url;
}

/** The orchestrator's WebSocket endpoint, derived from the same env var the REST calls use. */
function socketUrl(): string {
  return `${baseUrl().replace(/^http/, 'ws')}/api/ai/live-ws`;
}

/**
 * Turn a WebSocket close into a sentence, WITHOUT throwing away what the server said.
 *
 * Far less of this file's job than it was. The server now delivers its refusals as an `error`
 * frame with a message written for a salon employee, so a close code only has to explain the cases
 * where no frame arrived at all — which means the socket never reached our service.
 *
 * The one rule that carries over unchanged: raw close reasons never go on screen. The refusal
 * behind the original fault was
 *
 *     1011 "Your prepayment credits are depleted. Please go to AI Studio at
 *           https://ai.studio/projects to manage your project and billing"
 *
 * Show that to a salon owner and they will reasonably conclude their Hivance subscription has
 * lapsed, which is alarming and false. Google's text now lands in Cloud Run's logs via
 * live._close_detail, first-hand, on the server side of the socket — the place it should always
 * have gone.
 */
function describeClose(code: number, started: boolean): string {
  // A session that WAS running and then ended is a different event from one that never began.
  if (started) {
    return 'The voice connection closed before it finished. Tap the mic to carry on.';
  }

  switch (code) {
    // No close frame — the socket died at the network layer, before or during the upgrade. This is
    // the only band that can genuinely be the phone in the user's hand: a lost signal mid-upgrade,
    // or an ISP/corporate proxy that blocks WebSockets, both look exactly like this.
    case 1006:
      return 'Voice couldn’t connect — check your connection and tap the mic to try again.';
    // 1008 is our own origin rejection, 1011 an unhandled server fault. Neither is the salon's to
    // fix, and neither should have happened.
    case 1008:
    case 1011:
      return 'Voice isn’t available right now — that’s on our side, not your salon. '
        + 'You can still type your question.';
    default:
      return 'Voice couldn’t start. You can still type your question.';
  }
}

/**
 * Float32 at the device rate → 16-bit PCM at 16 kHz.
 *
 * Nearest-neighbour decimation rather than a proper resampling filter. That aliases, and for
 * music it would be audibly wrong — but this is speech into a speech recogniser, the ratio is
 * usually an integer 3:1 (48k→16k), and the alternative is shipping a filter bank to a phone
 * on a 2G connection. Revisit only if transcription accuracy turns out to be the weak link.
 *
 * The `<ArrayBuffer>` on the return type is not decoration: TypeScript 5.7 made typed arrays
 * generic over their backing buffer, and `WebSocket.send` will not accept one that might be backed
 * by a SharedArrayBuffer. Narrowing it here is what makes the send site clean.
 */
function toPcm16(input: Float32Array, fromRate: number): Uint8Array<ArrayBuffer> {
  const ratio = fromRate / INPUT_SAMPLE_RATE;
  const outLength = Math.floor(input.length / ratio);
  const out = new Int16Array(new ArrayBuffer(outLength * 2));
  for (let i = 0; i < outLength; i++) {
    const s = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

export class LiveVoiceSession {
  private ws: WebSocket | null = null;
  private micStream: MediaStream | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;

  /** When the next queued chunk should start, in outputCtx time. */
  private playCursor = 0;
  private activeSources: AudioBufferSourceNode[] = [];

  private hardStopTimer: number | null = null;
  /** Server-supplied conversation ceiling, in seconds. Armed once the session is live. */
  private ceilingSeconds = 45;
  private closed = false;

  /**
   * Has the conversation actually begun?
   *
   * An open socket is not a live session. Between the two sit the JWT check, the role check, the
   * daily cap, and the Vertex handshake — any of which can refuse. `ready` is set only by the
   * server's `ready` frame, which it sends after Gemini has accepted the setup. Everything
   * downstream keys off it: the microphone is not opened until it is set, and a close before it is
   * set means nothing was billed and no slot was spent.
   */
  private ready = false;
  private setupTimer: number | null = null;
  /**
   * Whether a message has already been shown to the user. Keeps cleanup() from resetting the mic
   * to its neutral 'idle' look over the top of an explanation they have not read yet.
   */
  private errored = false;
  /** Logged once per session rather than per dropped chunk. */
  private warnedBackpressure = false;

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

    let token: string | undefined;
    try {
      // Read fresh — a cached token is the one that has just expired.
      const { data } = await supabase.auth.getSession();
      token = data.session?.access_token;
    } catch {
      /* handled by the check below */
    }
    if (!token) {
      this.fail('Please sign in again to use voice.');
      this.cleanup();
      return;
    }

    // MICROPHONE BEFORE SOCKET, which reverses the old order and is worth the sentence.
    //
    // The old flow asked the server first so that a user over their daily cap was never prompted
    // for permission they could not use. That was right when the server only minted a token. It is
    // wrong now: opening the socket claims the slot AND starts the Gemini session, so a permission
    // dialog waiting on a human would burn seconds off a 45-second conversation that is billed by
    // the second.
    //
    // The cost of the reversal is one unnecessary prompt for a user who is already out of sessions,
    // once, since browsers remember the grant per origin. Cheap, next to a metered session ticking
    // away behind a modal.
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      // The name is the useful part: NotAllowedError is a denied permission, NotFoundError is a
      // device with no usable microphone, and those need completely different answers from us.
      console.error('[voice] getUserMedia failed', err);
      this.fail('Microphone access is needed for voice. You can still type your question.');
      this.cleanup();
      return;
    }
    if (this.closed) return; // stopped while the permission dialog was open

    // Armed BEFORE connecting, so it covers the upgrade and any cold start as well as the
    // handshake — see the note on SETUP_TIMEOUT_MS.
    this.setupTimer = window.setTimeout(() => {
      if (this.ready || this.closed) return;
      console.error('[voice] no ready frame within %dms', SETUP_TIMEOUT_MS);
      this.fail('Voice didn’t start in time. Tap the mic to try again.');
      this.stop();
    }, SETUP_TIMEOUT_MS);

    try {
      // THE JWT TRAVELS AS A SUBPROTOCOL. A browser's WebSocket constructor cannot set headers, so
      // there is no Authorization to use; a query parameter would write the token into every access
      // log on the way. Sec-WebSocket-Protocol is the one client-controlled header available and is
      // not logged by default. The server echoes WS_PROTOCOL — the plain one, never the jwt one.
      this.ws = new WebSocket(socketUrl(), [WS_PROTOCOL, `${WS_JWT_PREFIX}${token}`]);
    } catch (err) {
      console.error('[voice] WebSocket constructor threw', err);
      this.fail('Voice couldn’t start. You can still type your question.');
      this.cleanup();
      return;
    }

    // Without this, binary frames arrive as Blobs and every chunk of the reply needs an async read
    // before it can be scheduled — which is exactly how playback ends up stuttering.
    this.ws.binaryType = 'arraybuffer';

    this.ws.onopen = () => {
      // The socket is up. That is NOT an accepted session: the token, the role, the daily cap and
      // Gemini's own setup are all still ahead. Nothing is shown to the user here, which is the
      // correction that mattered most in the original bug — "Listening…" used to appear at this
      // moment, over a session the server had already refused.
      console.info('[voice] socket open; awaiting ready');
    };
    this.ws.onmessage = (event: MessageEvent) => this.handleFrame(event.data);
    this.ws.onerror = () => {
      // A WebSocket ErrorEvent carries no useful detail by design (it would leak cross-origin
      // information). The close that follows is where the reason lives, so this only logs.
      console.error('[voice] socket error; awaiting close for the reason');
    };
    this.ws.onclose = (e: CloseEvent) => this.handleServerClose(e);
  }

  /** One place that decides what the user is told AND that they have been told something. */
  private fail(message: string): void {
    this.errored = true;
    this.cb.onState('error');
    this.cb.onError(message);
  }

  /* ── Frames ───────────────────────────────────────────────────────────────────────────── */

  private handleFrame(data: unknown): void {
    if (this.closed) return;

    // Binary is always audio — 24 kHz PCM straight from the model, no envelope to parse.
    if (data instanceof ArrayBuffer) {
      this.cb.onState('speaking');
      this.enqueueAudio(data);
      return;
    }
    if (typeof data !== 'string') return;

    let frame: ServerFrame;
    try {
      frame = JSON.parse(data) as ServerFrame;
    } catch {
      console.warn('[voice] unparseable control frame');
      return;
    }

    switch (frame.type) {
      case 'ready':
        this.onReady(frame);
        break;

      case 'in_tx':
        if (frame.text) this.cb.onUserTranscript(frame.text, false);
        break;

      case 'out_tx':
        if (frame.text) {
          this.assistantTurnText += frame.text;
          this.cb.onAssistantTranscript(this.assistantTurnText, false);
        }
        break;

      case 'tool':
        // The model asked for a number and the server is fetching it under this user's own RLS.
        this.cb.onState('thinking');
        break;

      case 'tool_result':
        // The authoritative copy of the figures — for the card on screen, and for the digit linter
        // to check the speech against. It comes from the server now rather than from a fetch this
        // file made, which is why it is on the wire at all.
        if (frame.result) {
          this.turnPayloads.push(frame.result);
          this.cb.onToolResult(frame.name ?? '', frame.result);
        }
        break;

      case 'tool_error':
        // A refused or failed lookup. The model is told too and will usually say so out loud, so
        // this does not end the session — it just makes sure the reason reaches the screen.
        if (frame.message) this.cb.onError(frame.message);
        break;

      case 'interrupted':
        // Barge-in: the user started talking over the answer, so drop whatever is still queued
        // rather than letting the assistant finish a sentence nobody is listening to.
        this.stopPlayback();
        this.cb.onState('listening');
        break;

      case 'turn_end':
        this.cb.onAssistantTranscript(this.assistantTurnText, true);
        this.auditSpokenNumbers();
        this.assistantTurnText = '';
        this.turnPayloads = [];
        this.cb.onState('listening');
        break;

      case 'error':
        // Already written for a salon employee, server-side, with Google's own wording kept out of
        // it. Passed through rather than replaced by a code this file would have to translate back.
        console.error('[voice] server refused session', frame.reason);
        this.fail(frame.message || 'Voice isn’t available right now. You can still type.');
        break;

      case 'ended':
        this.onEnded(frame.reason);
        break;

      default:
        // An unknown frame from a newer server. Ignored rather than treated as an error, so a
        // deploy that adds a frame type does not break bundles already on people's phones.
        break;
    }
  }

  /**
   * The conversation is live. This — not the socket opening — is where a voice session begins.
   */
  private onReady(frame: ServerFrame): void {
    if (this.ready || this.closed) return;
    this.ready = true;

    if (this.setupTimer !== null) {
      clearTimeout(this.setupTimer);
      this.setupTimer = null;
    }

    // Reported here rather than held back. The count includes THIS session, and by the time a
    // `ready` frame exists the session has been accepted by Gemini — so unlike the old flow, where
    // admission came minutes before the handshake and could still be given back, the number is
    // already true.
    if (typeof frame.sessions_used_today === 'number' && typeof frame.sessions_per_day === 'number') {
      this.cb.onQuota?.(frame.sessions_used_today, frame.sessions_per_day);
    }

    this.ceilingSeconds = frame.max_session_seconds || 45;
    this.beginCapture();
    this.cb.onState('listening');

    // A BACKSTOP, not the cap. The real deadline is live.MAX_SESSION_SECONDS, enforced in the
    // server, which ends the session and sends `ended`/time_limit — so unlike the timer this
    // replaces, nothing about the bill depends on this line running. It exists for the case where
    // the socket wedges without closing, so the microphone indicator cannot stay on indefinitely.
    // The grace is what keeps it from pre-empting the server's own, tidier ending.
    this.hardStopTimer = window.setTimeout(
      () => this.stop(`Voice stops after ${this.ceilingSeconds} seconds. Tap the mic to carry on.`),
      (this.ceilingSeconds + 3) * 1000
    );
  }

  /** The server ended the conversation deliberately. Not a failure — say so accordingly. */
  private onEnded(reason?: string): void {
    if (this.closed) return;
    if (reason === 'time_limit') {
      this.cb.onError(`Voice stops after ${this.ceilingSeconds} seconds. Tap the mic to carry on.`);
    } else if (reason === 'interrupted') {
      this.cb.onError('The voice connection dropped. Tap the mic to carry on.');
    }
    // `complete` needs nothing said: the user tapped stop, or Gemini finished. The close follows.
    this.cleanup();
  }

  /**
   * The socket closed. With the proxy in place this is almost always AFTER an explanatory frame,
   * so the interesting case is the one where it is not — meaning nothing of ours ever answered.
   */
  private handleServerClose(e: CloseEvent): void {
    // Our own stop() already tore down and has said whatever needed saying.
    if (this.closed) return;

    const code = e?.code ?? 0;
    console.error('[voice] socket closed', {
      code,
      reason: e?.reason ?? '',
      wasClean: e?.wasClean,
      sessionWasLive: this.ready,
    });

    // If a frame already explained this, do not talk over it with a generic sentence.
    if (!this.errored) {
      if (!this.ready) this.fail(describeClose(code, false));
      else if (code !== 1000) this.fail(describeClose(code, true));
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
      const ws = this.ws;
      if (!ws || this.closed || ws.readyState !== WebSocket.OPEN) return;

      // See MAX_BUFFERED_BYTES: dropping a chunk keeps the conversation near real time, where
      // queueing it would push the whole exchange further behind with no way back.
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        if (!this.warnedBackpressure) {
          this.warnedBackpressure = true;
          console.warn('[voice] uplink behind; dropping audio to stay in real time');
        }
        return;
      }

      const pcm = toPcm16(e.inputBuffer.getChannelData(0), this.inputCtx!.sampleRate);
      try {
        ws.send(pcm);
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
  private enqueueAudio(pcm: ArrayBuffer): void {
    if (this.closed) return;
    // Normally already built by start(), inside the tap. Kept as a fallback rather than an
    // assertion because arriving audio with nowhere to play it is worth recovering from.
    this.ensureOutputContext();
    if (!this.outputCtx || pcm.byteLength < 2) return;

    // An odd byteLength would mean a truncated sample; floor rather than throw, because half a
    // sample of clipped audio is not worth ending a conversation over.
    const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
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
    // A deliberate goodbye before the close. Not to drain the model's last words — stop() means the
    // user tapped stop, and finishing a sentence they cut off is not a kindness. It is so the
    // server's log distinguishes a hang-up from a dropped socket, which are the same event at the
    // TCP layer and completely different events when someone asks why voice failed.
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'end' })); } catch { /* already gone */ }
    }
    try { ws?.close(1000); } catch { /* already gone */ }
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

    // No session to hand back any more. The refund for a session that never started is decided by
    // the server, which is the party that actually knows — see live.run_live_session. This used to
    // be a fetch from here, because the browser was the only party in the audio path.

    this.stopPlayback();

    if (this.ws) {
      // Detached before closing so a close event cannot re-enter cleanup or report a fault for a
      // teardown we initiated.
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try { this.ws.close(1000); } catch { /* already gone */ }
    }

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

    this.ws = null;
    this.micStream = null;
    this.inputCtx = null;
    this.outputCtx = null;
    this.processor = null;
    this.sourceNode = null;

    // Only reset the mic to its neutral look if nothing has been said to the user. Reporting
    // "Voice couldn’t start" and then immediately painting the button as though nothing happened
    // is how the original bug managed to be silent: the state machine returned to idle and took
    // the explanation with it.
    if (!this.errored) this.cb.onState('idle');
    this.cb.onClosed();
  }
}
