import { vi } from "vitest";

/** Test doubles for the microphone and `MediaRecorder`: no sound is made, the test decides what happens. */
export class FakeMediaRecorder {
  static supported = new Set<string>(["audio/webm;codecs=opus", "audio/webm"]);
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported(type: string): boolean {
    return FakeMediaRecorder.supported.has(type);
  }
  /** Makes `start()` throw, as a browser does when the recorder is not in a state that can start. */
  static failStart = false;
  static reset() {
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.failStart = false;
    FakeMediaRecorder.supported = new Set(["audio/webm;codecs=opus", "audio/webm"]);
  }
  static last(): FakeMediaRecorder {
    const last = FakeMediaRecorder.instances.at(-1);
    if (!last) throw new Error("nothing was recorded");
    return last;
  }

  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly options: { mimeType?: string } | undefined;

  constructor(
    readonly stream: unknown,
    options?: { mimeType?: string },
  ) {
    this.options = options;
    this.mimeType = options?.mimeType ?? "";
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    if (FakeMediaRecorder.failStart) throw new DOMException("cannot start", "InvalidStateError");
    this.state = "recording";
  }

  stop(): void {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array(64)], { type: this.mimeType || "audio/webm" }) });
    this.onstop?.();
  }
}

/** One track of a microphone stream the fake handed out. */
export interface FakeTrack {
  stopped: boolean;
}

export interface FakeMicrophone {
  getUserMedia: ReturnType<typeof vi.fn>;
  stops: number;
  /** Every track of every stream handed out so far, in order. A microphone is off when all its tracks are stopped. */
  tracks: FakeTrack[];
  /** The next request waits, as it does while the browser shows its permission prompt; the call answers it. */
  hold(): { grant(): void; refuse(name: string): void };
  /** Makes the next request for the microphone fail with a browser error of this name. */
  refuseWith(name: string): void;
}

/** Installs the fakes on the window; call the returned function to put the browser's own back. */
export function installMicrophone(): { mic: FakeMicrophone; restore: () => void } {
  FakeMediaRecorder.reset();
  const mic: FakeMicrophone = {
    stops: 0,
    tracks: [],
    getUserMedia: vi.fn(),
    hold() {
      let answer!: { grant(): void; refuse(name: string): void };
      this.getUserMedia.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            answer = {
              grant: () => resolve(makeStream()),
              refuse: (name) => reject(new DOMException("refused", name)),
            };
          }),
      );
      return {
        grant: () => answer.grant(),
        refuse: (name) => answer.refuse(name),
      };
    },
    refuseWith(name) {
      this.getUserMedia.mockRejectedValueOnce(new DOMException("refused", name));
    },
  };
  const makeStream = () => {
    const track: FakeTrack = { stopped: false };
    mic.tracks.push(track);
    return {
      getTracks: () => [
        {
          stop: () => {
            mic.stops += 1;
            track.stopped = true;
          },
        },
      ],
    };
  };
  mic.getUserMedia.mockImplementation(async () => makeStream());
  const original = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: mic.getUserMedia },
    configurable: true,
  });
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  return {
    mic,
    restore: () => {
      vi.unstubAllGlobals();
      if (original) Object.defineProperty(navigator, "mediaDevices", original);
      else Reflect.deleteProperty(navigator, "mediaDevices");
    },
  };
}
