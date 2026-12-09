import { describe, expect, it, vi } from "vitest";
import { createShutdownController, installUnhandledRejectionLogger } from "../../src/daemon/main.js";
import { FakeClock } from "../helpers/fake-clock.js";

const logger = () => ({ warn: vi.fn(), error: vi.fn() });

describe("createShutdownController", () => {
  it("Given a stop that rejects, When shutdown is requested, Then the error is logged and done resolves", async () => {
    const log = logger();
    const forceExit = vi.fn();
    const c = createShutdownController({
      stop: () => Promise.reject(new Error("boom")),
      logger: log,
      forceExit,
      clock: new FakeClock(),
    });
    c.request();
    await c.done;
    expect(log.error).toHaveBeenCalledWith({ err: "boom" }, "daemon stop failed");
    expect(forceExit).not.toHaveBeenCalled();
  });

  it("Given a stop that never finishes, When the timeout elapses, Then exit is forced", () => {
    const clock = new FakeClock();
    const forceExit = vi.fn();
    const c = createShutdownController({
      stop: () => new Promise<void>(() => undefined),
      logger: logger(),
      timeoutMs: 1000,
      forceExit,
      clock,
    });
    c.request();
    clock.advance(1000);
    expect(forceExit).toHaveBeenCalledWith(1);
  });

  it("Given a shutdown in progress, When a second signal arrives, Then exit is forced", () => {
    const forceExit = vi.fn();
    const c = createShutdownController({
      stop: () => new Promise<void>(() => undefined),
      logger: logger(),
      forceExit,
      clock: new FakeClock(),
    });
    c.request();
    c.request();
    expect(forceExit).toHaveBeenCalledWith(1);
  });
});

describe("installUnhandledRejectionLogger", () => {
  it("Given the logger installed, When a rejection goes unhandled, Then it is logged", async () => {
    const log = { error: vi.fn() };
    const remove = installUnhandledRejectionLogger(log);
    try {
      process.emit("unhandledRejection", new Error("late"), Promise.resolve());
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error.mock.calls[0]?.[1]).toBe("unhandled promise rejection");
    } finally {
      remove();
    }
  });
});
