import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { audioModule, bindAudioPipeline } from "../../src/audio/module.js";
import { AudioPipeline } from "../../src/audio/pipeline.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { WaError } from "../../src/core/types.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeWaApi } from "../helpers/fake-api.js";
import { FakeConverter } from "../helpers/fake-converter.js";
import { FakeTranscriber } from "../helpers/fake-transcriber.js";
import { makeTempDir, removeDir } from "./fixtures.js";

let dir: string;
let media: string;
const route = audioModule.rpcRoutes.transcribe;

beforeEach(async () => {
  dir = await makeTempDir();
  media = join(dir, "media");
  await mkdir(media);
  await writeFile(join(media, "a.ogg"), "x");
  await writeFile(join(dir, "elsewhere.ogg"), "x");
  bindAudioPipeline({
    pipeline: new AudioPipeline({
      converter: new FakeConverter(),
      transcriber: new FakeTranscriber(),
      tmpRoot: dir,
    }),
    mediaDir: media,
  });
});
afterEach(async () => {
  bindAudioPipeline(null);
  await removeDir(dir);
});

describe("audioModule descriptor", () => {
  it("Given the descriptor then it declares the transcribe route, the MCP tool and one CLI command", () => {
    expect(audioModule.name).toBe("audio");
    expect(Object.keys(audioModule.rpcRoutes)).toEqual(["transcribe"]);
    expect(route?.actors).toEqual(["cli", "mcp", "assistant"]);
    const tool = audioModule.mcpTools[0];
    expect(tool?.name).toBe("wa_transcribe_audio");
    expect(tool?.rpcMethod).toBe("transcribe");
    expect(tool?.profiles).toEqual(["full", "assistant"]);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(audioModule.cliCommands).toHaveLength(1);
  });
});

describe("transcribe route", () => {
  const ctx = (actor: "cli" | "mcp" | "assistant") => ({ actor, runId: null });

  it("Given the assistant and a file in the media dir when transcribing then the text is returned as untrusted_text", async () => {
    const out = await route?.call({ path: join(media, "a.ogg") }, ctx("assistant"));
    expect(out).toEqual({
      untrusted_text: "ola mundo",
      language: "pt",
      durationMs: 10,
      transcriber: "fake-transcriber",
    });
  });

  it("Given a non-human actor and a file outside the media dir then it is refused", async () => {
    for (const actor of ["mcp", "assistant"] as const) {
      await expect(route?.call({ path: join(dir, "elsewhere.ogg") }, ctx(actor))).rejects.toThrow(
        /media directory/,
      );
    }
  });

  it("Given the human cli and a file anywhere when transcribing then it works", async () => {
    const out = (await route?.call({ path: join(dir, "elsewhere.ogg") }, ctx("cli"))) as {
      untrusted_text: string;
    };
    expect(out.untrusted_text).toBe("ola mundo");
  });

  it("Given an invalid input then the schema rejects it", async () => {
    await expect(route?.call({ path: 42 }, ctx("cli"))).rejects.toThrow();
  });

  it("Given no bound pipeline when transcribing then it answers UNSUPPORTED", async () => {
    bindAudioPipeline(null);
    await expect(route?.call({ path: join(media, "a.ogg") }, ctx("cli"))).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(WaError).toBeDefined();
  });
});

describe("wa transcribe", () => {
  class ModuleApi extends FakeWaApi {
    readonly moduleCalls: { method: string; input: unknown }[] = [];
    async callModule<T>(method: string, input: unknown): Promise<T> {
      this.moduleCalls.push({ method, input });
      return { untrusted_text: "ola mundo", language: "pt", durationMs: 10, transcriber: "fake" } as T;
    }
  }

  it("Given the daemon API when running `wa transcribe file` then it calls the transcribe route with an absolute path and prints the text", async () => {
    const api = new ModuleApi();
    const h = createHarness({ api });
    const program = buildProgram(h.deps, [audioModule]);
    let out = "";
    h.deps.io.out = (t) => {
      out += t;
    };
    const code = await runProgram(program, h.deps, ["transcribe", "note.ogg"]);
    expect(code).toBe(0);
    expect(out.trim()).toBe("ola mundo");
    expect(api.moduleCalls).toHaveLength(1);
    expect(api.moduleCalls[0]?.method).toBe("transcribe");
    const input = api.moduleCalls[0]?.input as { path: string } | undefined;
    expect(input?.path.startsWith("/")).toBe(true);
  });

  it("Given --json when running `wa transcribe` then it prints the route result as JSON", async () => {
    const api = new ModuleApi();
    const h = createHarness({ api });
    const program = buildProgram(h.deps, [audioModule]);
    let out = "";
    h.deps.io.out = (t) => {
      out += t;
    };
    const code = await runProgram(program, h.deps, ["--json", "transcribe", "note.ogg"]);
    expect(code).toBe(0);
    expect(JSON.parse(out).untrusted_text).toBe("ola mundo");
  });
});
