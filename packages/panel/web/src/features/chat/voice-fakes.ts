import { vi } from "vitest";

/** Test doubles for the microphone and `MediaRecorder`: no sound is made, the test decides what happens. */
export class FakeMediaRecorder {
  static supported = new Set<string>(["audio/webm;codecs=opus", "audio/webm"]);
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported(type: string): boolean {
    return FakeMediaRecorder.supported.has(type);
  }
  static reset() {
    FakeMediaRecorder.instances = [];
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
    this.state = "recording";
  }

  stop(): void {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array(64)], { type: this.mimeType || "audio/webm" }) });
    this.onstop?.();
  }
}

export interface FakeMicrophone {
  getUserMedia: ReturnType<typeof vi.fn>;
  stops: number;
  /** Makes the next request for the microphone fail with a browser error of this name. */
  refuseWith(name: string): void;
}

/** Installs the fakes on the window; call the returned function to put the browser's own back. */
export function installMicrophone(): { mic: FakeMicrophone; restore: () => void } {
  FakeMediaRecorder.reset();
  const mic: FakeMicrophone = {
    stops: 0,
    getUserMedia: vi.fn(),
    refuseWith(name) {
      this.getUserMedia.mockRejectedValueOnce(new DOMException("refused", name));
    },
  };
  mic.getUserMedia.mockImplementation(async () => ({
    getTracks: () => [
      {
        stop: () => {
          mic.stops += 1;
        },
      },
    ],
  }));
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
