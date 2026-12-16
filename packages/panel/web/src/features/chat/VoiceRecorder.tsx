import { type ReactNode, useEffect, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import type { VoiceSendResult } from "./chat-internals.js";
import { clockOf, extensionOf, MAX_VOICE_SECONDS, useVoiceRecorder } from "./use-voice-recorder.js";

interface Props {
  /** Uploads the recording and sends it as a message; `onProgress` gets the fraction uploaded. */
  onSend: (file: File, onProgress: (fraction: number) => void) => Promise<VoiceSendResult>;
  /** True while the recorder is open (asking, recording, listening or sending): the host hides what it replaces. */
  onActiveChange?: (active: boolean) => void;
  /** Shown for a few seconds after a voice note went out. */
  afterSend?: ReactNode;
  disabled?: boolean;
}

const BAR_COUNT = 5;
/** How long the "audio sent" note stays. */
const SENT_NOTE_MS = 5000;

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12h-2Z"
      />
    </svg>
  );
}

/**
 * Records a voice note: tap the microphone, speak, stop, listen if you want, then send or throw away. It shows the time
 * and a level while recording, says why in words when the microphone is blocked or missing, and announces each step.
 */
export function VoiceRecorder({ onSend, onActiveChange, afterSend, disabled = false }: Props) {
  const recorder = useVoiceRecorder();
  const [sending, setSending] = useState<number | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const sentTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { phase } = recorder;

  const active = phase !== "idle" || sending !== null;
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current === active) return;
    reported.current = active;
    onActiveChange?.(active);
  }, [active, onActiveChange]);
  useEffect(
    () => () => {
      if (sentTimer.current !== null) clearTimeout(sentTimer.current);
    },
    [],
  );

  // Each step is said once to a screen reader.
  useEffect(() => {
    if (phase === "recording") setAnnouncement(t.chat.voice.recording);
    else if (phase === "recorded") {
      setAnnouncement(
        recorder.limitReached
          ? t.chat.voice.limitReached(clockOf(MAX_VOICE_SECONDS))
          : t.chat.voice.recorded(clockOf(recorder.recording?.seconds ?? 0)),
      );
    } else if (phase === "error" && recorder.error !== null) {
      setAnnouncement(t.chat.voice.errors[recorder.error] ?? t.chat.voice.errors.failed ?? "");
    }
  }, [phase, recorder.limitReached, recorder.recording, recorder.error]);

  async function send() {
    const recording = recorder.recording;
    if (recording === null || sending !== null) return;
    setSendError(null);
    setSending(0);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = new File([recording.blob], `audio-${stamp}.${extensionOf(recording.type)}`, {
      type: recording.type,
    });
    const result = await onSend(file, (fraction) => setSending(fraction));
    setSending(null);
    if (result.ok) {
      recorder.discard();
      setSentAt(Date.now());
      setAnnouncement(t.chat.voice.sent);
      if (sentTimer.current !== null) clearTimeout(sentTimer.current);
      sentTimer.current = setTimeout(() => setSentAt(null), SENT_NOTE_MS);
    } else {
      setSendError(t.chat.voice.sendErrors[result.code] ?? t.chat.voice.sendErrors.failed ?? "");
    }
  }

  function discard() {
    recorder.discard();
    setSendError(null);
    setAnnouncement(t.chat.voice.discarded);
  }

  const status = (
    <p className="sr-only" role="status">
      {announcement}
    </p>
  );
  const note =
    sentAt !== null && afterSend !== undefined ? <div className="chat-voice-note">{afterSend}</div> : null;

  if (phase === "idle" && sending === null) {
    return (
      <>
        <button
          type="button"
          className="btn chat-mic"
          aria-label={t.chat.voice.record}
          disabled={disabled}
          onClick={() => void recorder.start()}
        >
          <MicIcon />
        </button>
        {note}
        {status}
      </>
    );
  }

  if (phase === "asking") {
    return (
      <div className="chat-voice" data-phase="asking">
        <p className="chat-voice-text">{t.chat.voice.asking}</p>
        <button
          type="button"
          className="btn btn-quiet chat-voice-button"
          aria-label={t.chat.voice.cancel}
          onClick={discard}
        >
          <span aria-hidden="true">×</span>
        </button>
        {status}
      </div>
    );
  }

  if (phase === "error") {
    const key = recorder.error ?? "failed";
    return (
      <div className="chat-voice" data-phase="error">
        <p className="chat-voice-text" role="alert">
          {t.chat.voice.errors[key] ?? t.chat.voice.errors.failed}
        </p>
        <button type="button" className="btn chat-voice-button" onClick={() => void recorder.start()}>
          {t.chat.voice.retry}
        </button>
        <button
          type="button"
          className="btn btn-quiet chat-voice-button"
          aria-label={t.chat.voice.cancel}
          onClick={discard}
        >
          <span aria-hidden="true">×</span>
        </button>
        {status}
      </div>
    );
  }

  if (phase === "recording") {
    return (
      <div className="chat-voice" data-phase="recording">
        <button
          type="button"
          className="btn btn-quiet chat-voice-button"
          aria-label={t.chat.voice.cancel}
          onClick={discard}
        >
          <span aria-hidden="true">×</span>
        </button>
        <div className="chat-voice-meter">
          <span className="chat-voice-dot" aria-hidden="true" />
          <span className="chat-voice-time">
            {t.chat.voice.elapsed(clockOf(recorder.seconds), clockOf(MAX_VOICE_SECONDS))}
          </span>
          <span
            className="chat-voice-bars"
            role="img"
            aria-label={t.chat.voice.level}
            data-level={recorder.level.toFixed(2)}
          >
            {Array.from({ length: BAR_COUNT }, (_, index) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: five fixed bars that never reorder
                key={index}
                className="chat-voice-bar"
                style={{
                  transform: `scaleY(${Math.max(0.15, Math.min(1, recorder.level * (0.6 + index * 0.2)))})`,
                }}
              />
            ))}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-primary chat-voice-button"
          aria-label={t.chat.voice.stop}
          onClick={recorder.stop}
        >
          <span aria-hidden="true">■</span>
        </button>
        {status}
      </div>
    );
  }

  // Recorded (listen, then send or throw away) or sending.
  const uploading = sending !== null;
  return (
    <div className="chat-voice" data-phase={uploading ? "sending" : "recorded"}>
      <button
        type="button"
        className="btn btn-quiet chat-voice-button"
        aria-label={t.chat.voice.discard}
        disabled={uploading}
        onClick={discard}
      >
        <span aria-hidden="true">×</span>
      </button>
      <div className="chat-voice-meter">
        {recorder.recording === null ? null : (
          // biome-ignore lint/a11y/useMediaCaption: it is the owner's own recording, played before it is sent
          <audio
            className="chat-voice-player"
            controls
            src={recorder.recording.url}
            aria-label={t.chat.voice.preview}
          />
        )}
        {uploading ? (
          <span className="chat-voice-text">{t.chat.voice.sending(Math.round((sending ?? 0) * 100))}</span>
        ) : (
          <span className="chat-voice-time">{clockOf(recorder.recording?.seconds ?? 0)}</span>
        )}
      </div>
      <button
        type="button"
        className="btn btn-primary chat-voice-button chat-voice-send"
        aria-label={t.chat.voice.send}
        disabled={uploading}
        onClick={() => void send()}
      >
        {t.chat.send}
      </button>
      {sendError === null ? null : (
        <p className="chat-voice-error" role="alert">
          {sendError}
        </p>
      )}
      {status}
    </div>
  );
}
