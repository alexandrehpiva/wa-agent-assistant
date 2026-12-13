import { useCallback, useEffect, useRef, useState } from "react";

/** The longest recording, in seconds. A voice note is a short thing; past this the recording stops by itself. */
export const MAX_VOICE_SECONDS = 300;

/** How often the timer and the level are refreshed on screen. */
const TICK_MS = 200;

/** The formats to try, best first: the one Chrome on Android records, then what other browsers record. */
export const PREFERRED_AUDIO_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
] as const;

export type RecorderPhase = "idle" | "asking" | "recording" | "recorded" | "error";
export type RecorderError = "denied" | "no_device" | "unsupported" | "failed";

/** The first preferred format this browser can record, or `""` to let the browser choose. */
export function pickRecordingType(isSupported: (type: string) => boolean): string {
  return PREFERRED_AUDIO_TYPES.find((type) => isSupported(type)) ?? "";
}

/** The file extension for a recorded type (the server detects the real type from the bytes anyway). */
export function extensionOf(type: string): string {
  if (type.includes("webm")) return "webm";
  if (type.includes("ogg")) return "ogg";
  if (type.includes("mp4") || type.includes("m4a")) return "m4a";
  return "webm";
}

/** Minutes and seconds as `m:ss`. */
export function clockOf(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** The name the error of `getUserMedia` stands for. */
export function errorOf(cause: unknown): RecorderError {
  const name = cause instanceof DOMException || cause instanceof Error ? cause.name : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError")
    return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError")
    return "no_device";
  return "failed";
}

export interface VoiceRecorder {
  phase: RecorderPhase;
  error: RecorderError | null;
  /** Seconds recorded so far (while recording) or in total (once recorded). */
  seconds: number;
  /** The sound level, 0 to 1, for the bars; 0 where the browser cannot measure it. */
  level: number;
  /** Set once the recording is ready: the sound and a local address to play it. */
  recording: { blob: Blob; url: string; type: string; seconds: number } | null;
  /** True when the recording stopped because it reached `MAX_VOICE_SECONDS`. */
  limitReached: boolean;
  start(): Promise<void>;
  stop(): void;
  /** Throws away what is being recorded or was recorded. */
  discard(): void;
}

interface Session {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  startedAt: number;
  context: AudioContext | null;
  analyser: AnalyserNode | null;
  timer: ReturnType<typeof setInterval>;
  cancelled: boolean;
  type: string;
}

function startMeter(stream: MediaStream): { context: AudioContext | null; analyser: AnalyserNode | null } {
  const Context =
    typeof window === "undefined"
      ? undefined
      : (window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (Context === undefined) return { context: null, analyser: null };
  try {
    const context = new Context();
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    context.createMediaStreamSource(stream).connect(analyser);
    return { context, analyser };
  } catch {
    return { context: null, analyser: null };
  }
}

function levelOf(analyser: AnalyserNode | null): number {
  if (analyser === null) return 0;
  const samples = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) {
    const centered = (sample - 128) / 128;
    sum += centered * centered;
  }
  return Math.min(1, Math.sqrt(sum / samples.length) * 3);
}

/**
 * Records the microphone with `MediaRecorder` in the format the browser prefers (Opus in WebM on Chrome for Android),
 * with a timer, a level for the bars and a limit on the length. Nothing leaves the page here: the sound stays in memory
 * until the owner sends or throws it away, and the microphone is released as soon as the recording stops.
 */
export function useVoiceRecorder(): VoiceRecorder {
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [error, setError] = useState<RecorderError | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [recording, setRecording] = useState<VoiceRecorder["recording"]>(null);
  const [limitReached, setLimitReached] = useState(false);
  const session = useRef<Session | null>(null);
  const urlRef = useRef<string | null>(null);
  /** Counts the requests for the microphone; a request whose number is no longer current has been given up. */
  const attempt = useRef(0);
  /** True from the tap until the browser answers: set at once, so a second tap in the same moment is ignored. */
  const asking = useRef(false);

  const release = useCallback(() => {
    const current = session.current;
    if (current === null) return;
    clearInterval(current.timer);
    for (const track of current.stream.getTracks()) track.stop();
    void current.context?.close().catch(() => undefined);
    session.current = null;
  }, []);

  const forgetRecording = useCallback(() => {
    if (urlRef.current !== null && typeof URL.revokeObjectURL === "function")
      URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    setRecording(null);
  }, []);

  const stop = useCallback(() => {
    const current = session.current;
    if (current === null || current.recorder.state === "inactive") return;
    current.recorder.stop();
  }, []);

  /**
   * Gives up the request for the microphone that is waiting for the browser (or is about to start): whatever it
   * resolves to later is stopped and dropped. Taking the number forward is what tells the waiting `start` it is stale.
   */
  const abandonAttempt = useCallback(() => {
    attempt.current += 1;
    asking.current = false;
  }, []);

  const discard = useCallback(() => {
    abandonAttempt();
    const current = session.current;
    if (current !== null) {
      current.cancelled = true;
      if (current.recorder.state !== "inactive") current.recorder.stop();
      release();
    }
    forgetRecording();
    setLimitReached(false);
    setSeconds(0);
    setLevel(0);
    setError(null);
    setPhase("idle");
  }, [abandonAttempt, release, forgetRecording]);

  const start = useCallback(async () => {
    // A synchronous guard: two taps before the screen redraws must not open two microphones.
    if (session.current !== null || asking.current) return;
    forgetRecording();
    setLimitReached(false);
    setError(null);
    const devices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    if (
      devices === undefined ||
      typeof devices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      setError("unsupported");
      setPhase("error");
      return;
    }
    attempt.current += 1;
    const mineAttempt = attempt.current;
    asking.current = true;
    setPhase("asking");
    let stream: MediaStream;
    try {
      stream = await devices.getUserMedia({ audio: true });
    } catch (cause) {
      if (attempt.current !== mineAttempt) return;
      asking.current = false;
      setError(errorOf(cause));
      setPhase("error");
      return;
    }
    // The owner cancelled, or left the screen, while the browser was still asking: the microphone it gives now has no
    // one to use it and is turned off at once.
    if (attempt.current !== mineAttempt) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    asking.current = false;
    let mine: Session | null = null;
    try {
      const type = pickRecordingType((candidate) => MediaRecorder.isTypeSupported?.(candidate) === true);
      const recorder =
        type === "" ? new MediaRecorder(stream) : new MediaRecorder(stream, { mimeType: type });
      const { context, analyser } = startMeter(stream);
      const chunks: Blob[] = [];
      const startedAt = Date.now();
      const timer = setInterval(() => {
        const elapsed = (Date.now() - startedAt) / 1000;
        setSeconds(elapsed);
        setLevel(levelOf(analyser));
        if (elapsed >= MAX_VOICE_SECONDS) {
          setLimitReached(true);
          if (recorder.state !== "inactive") recorder.stop();
        }
      }, TICK_MS);
      const created: Session = {
        recorder,
        stream,
        chunks,
        startedAt,
        context,
        analyser,
        timer,
        cancelled: false,
        type,
      };
      mine = created;
      session.current = created;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = () => {
        created.cancelled = true;
        release();
        setError("failed");
        setPhase("error");
      };
      recorder.onstop = () => {
        const total = Math.min(MAX_VOICE_SECONDS, (Date.now() - startedAt) / 1000);
        const cancelled = created.cancelled;
        release();
        if (cancelled) return;
        const mime = recorder.mimeType || type || "audio/webm";
        const blob = new Blob(chunks, { type: mime });
        if (blob.size === 0) {
          setError("failed");
          setPhase("error");
          return;
        }
        const url = typeof URL.createObjectURL === "function" ? URL.createObjectURL(blob) : "";
        urlRef.current = url === "" ? null : url;
        setSeconds(total);
        setLevel(0);
        setRecording({ blob, url, type: mime, seconds: total });
        setPhase("recorded");
      };
      setSeconds(0);
      recorder.start();
      setPhase("recording");
    } catch {
      // The recorder could not be built or started: nothing is left running, whichever step failed.
      if (mine !== null) mine.cancelled = true;
      release();
      for (const track of stream.getTracks()) track.stop();
      setError("failed");
      setPhase("error");
    }
  }, [forgetRecording, release]);

  // Leaving the screen with the microphone open turns it off.
  useEffect(
    () => () => {
      attempt.current += 1;
      asking.current = false;
      const current = session.current;
      if (current !== null) {
        current.cancelled = true;
        if (current.recorder.state !== "inactive") current.recorder.stop();
        release();
      }
      if (urlRef.current !== null && typeof URL.revokeObjectURL === "function")
        URL.revokeObjectURL(urlRef.current);
    },
    [release],
  );

  return { phase, error, seconds, level, recording, limitReached, start, stop, discard };
}
