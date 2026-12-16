/**
 * The three ways the panel calls attention: a short sound (Web Audio, nothing to download), a vibration (phones) and the
 * browser's own notification. Each one does nothing, quietly, where the browser does not offer it or has not allowed it.
 */
export interface Alerter {
  /** A short two-note chime. Silent until the owner has touched the page once (the browser refuses sound before). */
  playSound(): void;
  /** The alarm of an urgent request: louder, harsher and longer than the chime, so it cannot be taken for a message. */
  playUrgentSound(): void;
  vibrate(): void;
  /** A long vibration for an urgent request. */
  vibrateUrgent(): void;
  /** Whether the browser's notification can be asked for here. */
  browserSupported(): boolean;
  /** Asks the browser for permission; call it only from a click or tap of the owner. */
  requestBrowserPermission(): Promise<boolean>;
  showBrowser(input: {
    title: string;
    body: string;
    tag: string;
    onClick: () => void;
    /** Stays on screen until touched and vibrates long (an urgent request). */
    urgent?: boolean;
  }): void;
  /** Takes down the notification of a request that ended: the page's own and the one the service worker showed. */
  closeBrowser(tag: string): void;
}

const GESTURES = ["pointerdown", "keydown", "touchend"] as const;
const VIBRATION_PATTERN = [120, 70, 120];
const URGENT_VIBRATION_PATTERN = [600, 200, 600, 200, 600, 200, 1000];
/**
 * The alarm: three bursts of a square wave that alternate between two high, close notes (a siren, not a chime), three
 * times the loudness of the chime. Made with Web Audio, so there is no file to download, store or license.
 */
const ALARM_BURSTS = 3;
const ALARM_BURST_SECONDS = 0.42;
const ALARM_NOTES = [988, 1319] as const;
const ALARM_PEAK_GAIN = 0.5;
const NOTES = [
  { hz: 880, start: 0, length: 0.14 },
  { hz: 1175, start: 0.13, length: 0.22 },
] as const;
const PEAK_GAIN = 0.16;

type AudioContextClass = new () => AudioContext;

function audioClass(): AudioContextClass | null {
  const scope = window as unknown as {
    AudioContext?: AudioContextClass;
    webkitAudioContext?: AudioContextClass;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

export function createAlerter(): Alerter {
  let context: AudioContext | null = null;

  // Browsers only let a page make sound after the owner touched it: the first touch, key or click opens the way.
  const unlock = () => {
    for (const gesture of GESTURES) document.removeEventListener(gesture, unlock, true);
    const Context = audioClass();
    if (Context === null || context !== null) return;
    try {
      context = new Context();
      void context.resume?.();
    } catch {
      context = null;
    }
  };
  for (const gesture of GESTURES) document.addEventListener(gesture, unlock, true);

  return {
    playSound() {
      const audio = context;
      if (audio === null) return;
      try {
        if (audio.state === "suspended") void audio.resume();
        const origin = audio.currentTime;
        for (const note of NOTES) {
          const oscillator = audio.createOscillator();
          const gain = audio.createGain();
          oscillator.type = "sine";
          oscillator.frequency.value = note.hz;
          const from = origin + note.start;
          const to = from + note.length;
          gain.gain.setValueAtTime(0.0001, from);
          gain.gain.exponentialRampToValueAtTime(PEAK_GAIN, from + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, to);
          oscillator.connect(gain);
          gain.connect(audio.destination);
          oscillator.start(from);
          oscillator.stop(to + 0.02);
        }
      } catch {
        // A sound that cannot play is not worth an error.
      }
    },
    playUrgentSound() {
      const audio = context;
      if (audio === null) return;
      try {
        if (audio.state === "suspended") void audio.resume();
        const origin = audio.currentTime;
        for (let burst = 0; burst < ALARM_BURSTS; burst += 1) {
          const from = origin + burst * (ALARM_BURST_SECONDS + 0.12);
          const to = from + ALARM_BURST_SECONDS;
          const oscillator = audio.createOscillator();
          const gain = audio.createGain();
          oscillator.type = "square";
          oscillator.frequency.setValueAtTime(ALARM_NOTES[0], from);
          oscillator.frequency.setValueAtTime(ALARM_NOTES[1], from + ALARM_BURST_SECONDS / 2);
          gain.gain.setValueAtTime(0.0001, from);
          gain.gain.exponentialRampToValueAtTime(ALARM_PEAK_GAIN, from + 0.02);
          gain.gain.setValueAtTime(ALARM_PEAK_GAIN, to - 0.05);
          gain.gain.exponentialRampToValueAtTime(0.0001, to);
          oscillator.connect(gain);
          gain.connect(audio.destination);
          oscillator.start(from);
          oscillator.stop(to + 0.02);
        }
      } catch {
        // A sound that cannot play is not worth an error.
      }
    },
    vibrate() {
      try {
        navigator.vibrate?.(VIBRATION_PATTERN);
      } catch {
        // Some browsers refuse without a recent touch.
      }
    },
    vibrateUrgent() {
      try {
        navigator.vibrate?.(URGENT_VIBRATION_PATTERN);
      } catch {
        // Some browsers refuse without a recent touch.
      }
    },
    browserSupported: () => typeof window !== "undefined" && "Notification" in window,
    async requestBrowserPermission() {
      if (!("Notification" in window)) return false;
      if (Notification.permission === "granted") return true;
      if (Notification.permission === "denied") return false;
      try {
        return (await Notification.requestPermission()) === "granted";
      } catch {
        return false;
      }
    },
    closeBrowser(tag) {
      // The service worker's own notification of the same tag (the push shown while the panel was closed).
      const registrations = navigator.serviceWorker?.ready;
      void registrations
        ?.then((registration) => registration.getNotifications({ tag }))
        .then((shown) => {
          for (const notification of shown ?? []) notification.close();
        })
        .catch(() => undefined);
    },
    showBrowser({ title, body, tag, onClick, urgent }) {
      if (!("Notification" in window) || Notification.permission !== "granted") return;
      try {
        const shown = new Notification(title, {
          body,
          tag,
          ...(urgent === true
            ? { requireInteraction: true, renotify: true, vibrate: URGENT_VIBRATION_PATTERN }
            : {}),
        } as NotificationOptions);
        shown.onclick = () => {
          window.focus();
          onClick();
          shown.close();
        };
      } catch {
        // Some phones only show notifications through a service worker.
      }
    },
  };
}
