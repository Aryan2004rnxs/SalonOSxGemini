interface AudioMessageProps {
  url: string;
  transcript?: string;
}

/** Voice reply player (Phase 2: TTS/voice replies). Renders whenever a part is present. */
export default function AudioMessage({ url, transcript }: AudioMessageProps) {
  return (
    <div className="ai-audio-part">
      <audio controls preload="none" src={url} className="ai-audio-player" />
      {transcript && <p className="ai-audio-transcript text-small">{transcript}</p>}
    </div>
  );
}
