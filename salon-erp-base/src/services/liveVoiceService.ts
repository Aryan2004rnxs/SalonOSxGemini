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
  onClosed: () => void;
}

export interface LiveTokenResponse {
  token: string;
  model: string;
  max_session_seconds: number;
  sessions_used_today?: number;
  sessions_per_day?: number;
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
  private closed = false;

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

    let creds: LiveTokenResponse;
    try {
      creds = await requestLiveToken();
    } catch (err) {
      this.cb.onState('error');
      this.cb.onError(err instanceof Error ? err.message : 'Voice is not available.');
      return;
    }

    // Asked for AFTER the token, so a user who is over their daily cap is never prompted for
    // microphone permission they cannot use.
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch {
      this.cb.onState('error');
      this.cb.onError('Microphone access is needed for voice. You can still type your question.');
      return;
    }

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
          onopen: () => {
            this.beginCapture();
            this.cb.onState('listening');
          },
          onmessage: (msg: LiveServerMessage) => void this.handleMessage(msg),
          onerror: (e: ErrorEvent) => {
            this.cb.onState('error');
            this.cb.onError(e?.message || 'The voice connection dropped. You can still type.');
          },
          onclose: () => this.cleanup(),
        },
      });
    } catch (err) {
      this.cb.onState('error');
      this.cb.onError(err instanceof Error ? err.message : 'Voice could not start.');
      this.cleanup();
      return;
    }

    // A hard ceiling that does not depend on the user, the model, or a callback firing. Live
    // audio bills per second and this is a ₹199/month plan — a phone left face-up on the
    // counter must not be able to hold a session open.
    //
    // The fallback is 45 to match live.py's MAX_SESSION_SECONDS. It used to be 180, which is the
    // value that cap was LOWERED FROM: Live re-bills the whole session context on every turn, so
    // 180s is ~₹2.50 a session against ~₹1.20 at 45s — not 4× the seconds, worse. A response that
    // arrives without the field (an older revision, a proxy that strips it, a 0) would have
    // silently quadrupled the ceiling on the one path whose whole job is to bound it.
    const ceilingSeconds = creds.max_session_seconds || 45;
    this.hardStopTimer = window.setTimeout(
      // Says "seconds" because it is seconds. "A few minutes" was written when the cap was 180
      // and now reads as a bug to anyone whose mic cuts out at 45.
      () => this.stop(`Voice stops after ${ceilingSeconds} seconds. Tap the mic to carry on.`),
      ceilingSeconds * 1000
    );
  }

  /* ── Capture ──────────────────────────────────────────────────────────────────────────── */

  private beginCapture(): void {
    if (!this.micStream) return;

    // Not pinned to 16 kHz: forcing a rate the hardware does not support fails on some Android
    // devices. Take whatever the device gives and downsample in toPcm16.
    this.inputCtx = new AudioContext();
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
   * Queue one chunk of 24 kHz PCM.
   *
   * Scheduled against a running cursor rather than played on arrival: chunks land in bursts
   * over the network, and `start()`-ing each one immediately produces overlapping, stuttering
   * speech. The cursor is nudged forward to `currentTime` whenever it falls behind, which is
   * what recovers cleanly after a network stall.
   */
  private enqueueAudio(b64: string): void {
    if (!this.outputCtx) {
      // Pinned to the model's output rate. Letting the context pick its own would play 24 kHz
      // audio at 48 kHz — recognisable speech, at twice the pitch and half the length.
      this.outputCtx = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
      this.playCursor = this.outputCtx.currentTime;
    }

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

    this.cb.onState('idle');
    this.cb.onClosed();
  }
}
