import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  type AgentCliPorts,
  buildLaunchArgv,
  launchCursorSession,
} from "../../src/cursor-sessions/launch.js";

describe("buildLaunchArgv", () => {
  it("Given force true, When building argv, Then --force and --resume are present without ask mode", () => {
    const argv = buildLaunchArgv({
      sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      workspace: "/tmp/ws",
      prompt: "do X",
      force: true,
    });
    expect(argv).toContain("--force");
    expect(argv).toContain("--resume");
    expect(argv).toContain("--trust");
    expect(argv).not.toContain("ask");
    expect(argv.at(-1)).toBe("do X");
  });
});

describe("buildLaunchArgv id validation", () => {
  it.each(["--force", "../x", "a/b", "a b"])("Given the id %j, When building argv, Then it throws", (id) => {
    expect(() => buildLaunchArgv({ sessionId: id, workspace: "/tmp/ws", prompt: "p", force: false })).toThrow(
      /invalid Cursor session id/,
    );
  });
});

describe("launchCursorSession", () => {
  function fakePorts(behavior: "spawn" | "enoent") {
    const calls: { argv: string[]; options: Record<string, unknown> }[] = [];
    const ports = {
      resolveCommand: () => "agent",
      spawn: ((_cmd: string, argv: string[], options: Record<string, unknown>) => {
        calls.push({ argv, options });
        const child = new EventEmitter() as EventEmitter & { pid?: number; unref: () => void };
        child.unref = () => undefined;
        if (behavior === "spawn") {
          child.pid = 4242;
          setImmediate(() => child.emit("spawn"));
        } else {
          setImmediate(() =>
            child.emit("error", Object.assign(new Error("spawn agent ENOENT"), { code: "ENOENT" })),
          );
        }
        return child;
      }) as unknown as AgentCliPorts["spawn"],
    } satisfies AgentCliPorts;
    return { ports, calls };
  }
  const input = {
    sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    workspace: "/tmp/ws",
    prompt: "x",
    force: false,
  };

  it("Given the agent binary does not exist, When launching, Then the promise rejects instead of an unhandled error event", async () => {
    const { ports } = fakePorts("enoent");
    await expect(launchCursorSession(ports, input)).rejects.toThrow(/ENOENT/);
  });

  it("Given a healthy spawn, When launching, Then it resolves with the pid and never opens pipes that nobody reads", async () => {
    const { ports, calls } = fakePorts("spawn");
    const launched = await launchCursorSession(ports, input);
    expect(launched.pid).toBe(4242);
    expect(calls[0]?.options.stdio).toBe("ignore");
  });
});
