/**
 * Descriptor of the speech module: route `speak`, MCP tool `wa_speak` and command `wa speak`. The descriptor is
 * static; the daemon wires the real pipeline with `bindTts` at composition (like `bindAudioPipeline`). Without a
 * binding, the route answers `unavailable` with the reason.
 *
 * Flow: validates the input, resolves the text (by `messageId`, read from the database by the
 * `SelfMessageTextReader`, never from the model; or the given `text`), plans the parts and answers right away
 * `{ accepted, parts, estimatedSeconds, engine }`. Synthesis and sending continue in the background: each part goes
 * to the own chat through `sendVoice`, quoting the source message. A failure after the accept becomes a short
 * daemon notice in the own chat. A busy pipeline is refused immediately.
 *
 * `dryRun` (account owner only, in the terminal): generates the OGG without sending, copies the parts to
 * `dryRunDir` and returns the path, duration, engine and the time spent.
 */
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import type {
  AssistantModuleDescriptor,
  ModuleRpcContext,
  SelfMessageTextReader,
  SelfVoiceInput,
} from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { TTS_SPEED_MAX, TTS_SPEED_MIN } from "./config.js";
import { isTtsError, TtsError, type TtsFailureReason } from "./errors.js";
import type { TtsPipeline } from "./pipeline.js";

/** Pieces the daemon injects. */
export interface TtsBinding {
  pipeline: Pick<TtsPipeline, "prepare" | "speak" | "isBusy" | "engine">;
  /** Text of a message of the own chat (daemon database). */
  reader: SelfMessageTextReader;
  /** Voice note to the own chat (`WaService.sendSelfVoice`). */
  sendVoice(input: SelfVoiceInput): Promise<unknown>;
  /** Short text notice to the own chat (the daemon's notice channel). */
  notice(text: string): Promise<void>;
  /** Voices accepted in the request (those of the configured model); empty = the request cannot pick a voice. */
  voices: readonly string[];
  /** `assistant.tts.maxChars`. */
  maxChars: number;
  /** Where `dryRun` copies the generated OGG files. */
  dryRunDir: string;
  logger?: {
    info(obj: object, msg?: string): void;
    warn(obj: object, msg?: string): void;
  };
  now?: () => number;
}

/** Turned off by config (or still starting): the reason goes in the `unavailable` refusal. */
export interface TtsOff {
  off: string;
}

let state: TtsBinding | TtsOff | null = null;
/** Background requests of the current cycle (cancelled when the daemon turns the module off). */
const running = new Set<AbortController>();

/** Binds the pipeline, marks the module off with a reason, or (`null`) releases everything. Only the composition root calls it. */
export function bindTts(next: TtsBinding | TtsOff | null): void {
  if (next === null || "off" in next) {
    for (const controller of running) controller.abort();
    running.clear();
  }
  state = next;
}

const MAX_TEXT_CHARS = 100_000;
const MESSAGE_ID = /^[A-Za-z0-9:._-]{1,128}$/;

const speakFields = {
  messageId: z
    .string()
    .regex(MESSAGE_ID)
    .optional()
    .describe(
      "Id of the message of the owner's own chat to read aloud (hop 1 of <quoted_chain>). The daemon reads its text itself.",
    ),
  chatJid: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Chat of messageId, when known. Only the owner's own chat is accepted."),
  text: z
    .string()
    .min(1)
    .max(MAX_TEXT_CHARS)
    .optional()
    .describe(
      "Text to read aloud, written for listening (no markdown, lists or tables). Use instead of messageId.",
    ),
  voice: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,40}$/)
    .optional()
    .describe(
      "Voice of the configured model (for example pm_alex, pf_dora, pm_santa). Default: the configured one.",
    ),
  speed: z
    .number()
    .min(TTS_SPEED_MIN)
    .max(TTS_SPEED_MAX)
    .optional()
    .describe(`Speaking speed, ${TTS_SPEED_MIN} to ${TTS_SPEED_MAX}. Default: the configured one.`),
  wholeReply: z
    .boolean()
    .optional()
    .describe("When messageId is one part of a split answer, read all parts (default true)."),
};

/** MCP tool input (the MCP server needs the plain object). */
export const speakToolInput = z.strictObject(speakFields);

/** Route input: exactly one of `messageId` or `text`; `dryRun` only in the terminal. */
export const speakInput = z
  .strictObject({ ...speakFields, dryRun: z.boolean().optional() })
  .refine((v) => (v.messageId === undefined) !== (v.text === undefined), {
    message: "Provide exactly one of `messageId` or `text`.",
  })
  .refine((v) => v.chatJid === undefined || v.messageId !== undefined, {
    message: "`chatJid` only goes with `messageId`.",
  });
export type SpeakInput = z.infer<typeof speakInput>;

export interface SpeakAccepted {
  accepted: true;
  parts: number;
  estimatedSeconds: number;
  engine: string;
  /** Text cut by `maxChars` or by the maximum duration (the last part says so aloud). */
  truncated: boolean;
  /** Parts of a split answer joined together (`messageId`). */
  joinedParts: boolean;
  note: string;
}

export interface SpeakDryRunPart {
  path: string;
  seconds: number;
  bytes: number;
  engine: string;
}

export interface SpeakDryRun {
  dryRun: true;
  parts: SpeakDryRunPart[];
  estimatedSeconds: number;
  /** Time spent from the request until the last part is ready. */
  elapsedMs: number;
  engine: string;
  truncated: boolean;
}

/** Failure reason in plain words (the notice goes to the own chat, with no path or stderr). */
const REASON_WORDS: Readonly<Record<TtsFailureReason, string>> = {
  unavailable: "the voice engine is not installed or did not respond",
  timeout: "generation took too long",
  too_long: "the text is too long",
  empty_text: "there was no text to read",
  not_found: "the message was not found",
  not_self_chat: "the message is not from your own chat",
  synthesis_failed: "the voice engine failed",
  encode_failed: "the conversion to a voice note failed",
  aborted: "the request was cancelled",
  busy: "another audio was already being generated",
};

function failureWords(error: unknown): string {
  if (isTtsError(error)) return REASON_WORDS[error.reason];
  if (error instanceof WaError) {
    if (error.code === "NOT_CONNECTED") return "WhatsApp is disconnected";
    if (error.code === "RATE_LIMITED") return "the per-minute send limit was reached";
    return "sending the voice note failed";
  }
  return "internal error";
}

function unavailable(): TtsError {
  const current = state;
  const why =
    current && "off" in current
      ? current.off
      : "the assistant is not running or voice replies are not set up";
  return new TtsError("unavailable", `Voice replies are off: ${why}.`);
}

/** Resolves the text to speak from the request (`messageId` is read from the database, never from the model). */
async function resolveText(
  binding: TtsBinding,
  input: SpeakInput,
): Promise<{ text: string; quotedId?: string; joinedParts: boolean }> {
  if (input.text !== undefined) {
    if (input.text.length > binding.maxChars)
      throw new TtsError("too_long", `The text has more than ${binding.maxChars} characters.`);
    return { text: input.text, joinedParts: false };
  }
  const messageId = input.messageId as string;
  const read = await binding.reader.read({
    messageId,
    ...(input.chatJid !== undefined ? { chatJid: input.chatJid } : {}),
    ...(input.wholeReply !== undefined ? { wholeReply: input.wholeReply } : {}),
  });
  if (read.ok) return { text: read.text, quotedId: messageId, joinedParts: read.joinedParts };
  switch (read.reason) {
    case "not_connected":
      throw new TtsError("unavailable", "WhatsApp is not connected yet.");
    case "not_self_chat":
      throw new TtsError("not_self_chat", "wa_speak reads only messages of the owner's own chat.");
    case "not_found":
      throw new TtsError(
        "not_found",
        "No message with this id in the owner's own chat (wa_speak reads only the self chat; for other text pass `text`).",
      );
    default:
      throw new TtsError("empty_text", "This message has no text or transcript to read aloud.");
  }
}

/** Sends the parts in the background; a failure becomes a notice in the own chat. */
function sendInBackground(binding: TtsBinding, text: string, input: SpeakInput, quotedId?: string): void {
  const controller = new AbortController();
  running.add(controller);
  const startedAt = (binding.now ?? Date.now)();
  let sent = 0;
  let total = 0;
  void (async () => {
    try {
      for await (const part of binding.pipeline.speak(text, controller.signal, {
        ...(input.voice !== undefined ? { voice: input.voice } : {}),
        ...(input.speed !== undefined ? { speed: input.speed } : {}),
      })) {
        total = part.total;
        await binding.sendVoice({
          path: part.path,
          ...(quotedId !== undefined ? { quotedId } : {}),
          seconds: part.seconds,
          waveform: Uint8Array.from(part.waveform),
        });
        sent += 1;
      }
      binding.logger?.info(
        { event: "tts_reply_sent", parts: sent, elapsedMs: (binding.now ?? Date.now)() - startedAt },
        "voice reply sent",
      );
    } catch (error) {
      const reason = isTtsError(error) ? error.reason : error instanceof WaError ? error.code : "INTERNAL";
      binding.logger?.warn({ event: "tts_reply_failed", reason, sent, total }, "voice reply failed");
      if (controller.signal.aborted) return; // the daemon is turning the module off: nobody to notify
      const done = sent > 0 && total > 0 ? ` Sent ${sent} of ${total} parts.` : "";
      await binding.notice(`Could not generate the audio: ${failureWords(error)}.${done}`).catch(() => {
        binding.logger?.warn({ event: "tts_notice_failed" }, "could not send the voice reply failure notice");
      });
    } finally {
      running.delete(controller);
    }
  })();
}

/** `dryRun`: generates the parts, copies them to `dryRunDir` and sends nothing. */
async function dryRun(
  binding: TtsBinding,
  text: string,
  input: SpeakInput,
  signal: AbortSignal,
  estimatedSeconds: number,
  truncated: boolean,
): Promise<SpeakDryRun> {
  const now = binding.now ?? Date.now;
  const startedAt = now();
  await mkdir(binding.dryRunDir, { recursive: true, mode: 0o700 });
  await chmod(binding.dryRunDir, 0o700);
  const stamp = `${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const parts: SpeakDryRunPart[] = [];
  let engine = binding.pipeline.engine;
  for await (const part of binding.pipeline.speak(text, signal, {
    ...(input.voice !== undefined ? { voice: input.voice } : {}),
    ...(input.speed !== undefined ? { speed: input.speed } : {}),
  })) {
    const target = join(binding.dryRunDir, `speak-${stamp}-part-${part.index}.ogg`);
    await copyFile(part.path, target);
    await chmod(target, 0o600);
    parts.push({ path: target, seconds: part.seconds, bytes: part.bytes, engine: part.engine });
    engine = part.engine;
  }
  return { dryRun: true, parts, estimatedSeconds, elapsedMs: now() - startedAt, engine, truncated };
}

async function speak(input: SpeakInput, ctx: ModuleRpcContext): Promise<SpeakAccepted | SpeakDryRun> {
  const binding = state;
  if (!binding || "off" in binding) throw unavailable();
  if (input.dryRun && ctx.actor !== "cli")
    throw new WaError("POLICY_DENIED", "`dryRun` is only for the owner's terminal (wa speak --dry-run).");
  if (input.voice !== undefined && !binding.voices.includes(input.voice)) {
    const list =
      binding.voices.length > 0 ? binding.voices.join(", ") : "none (the engine has a fixed voice)";
    throw new WaError(
      "INVALID_INPUT",
      `Unknown voice ${input.voice}. Voices of the configured model: ${list}.`,
    );
  }
  const resolved = await resolveText(binding, input);
  if (binding.pipeline.isBusy())
    throw new TtsError("busy", "Another voice reply is being generated; try again in a few minutes.");
  const prepared = binding.pipeline.prepare(resolved.text);
  if (input.dryRun) {
    return dryRun(
      binding,
      resolved.text,
      input,
      ctx.signal ?? new AbortController().signal,
      prepared.estimatedSeconds,
      prepared.truncated,
    );
  }
  sendInBackground(binding, resolved.text, input, resolved.quotedId);
  return {
    accepted: true,
    parts: prepared.parts.length,
    estimatedSeconds: prepared.estimatedSeconds,
    engine: binding.pipeline.engine,
    truncated: prepared.truncated,
    joinedParts: resolved.joinedParts,
    note: "The daemon is generating the voice note(s) and sends them to the owner's own chat, quoting the message. End your turn with an empty answer unless they asked something else; never paste the text again.",
  };
}

// ---- CLI ---------------------------------------------------------------------------------------

/** Estrutural: o `DaemonClient` real tem `callModule`; o contexto do CLI devolve `WaApi`. */
interface ModuleCaller {
  callModule<T>(method: string, input: unknown, timeoutMs?: number): Promise<T>;
}

type CliRegistrar = (program: Command, ctx: TtsCliContext) => void;
interface TtsCliContext {
  api(): Promise<unknown>;
  emit(
    call: { args: string[]; opts: Record<string, unknown>; json: boolean },
    data: unknown,
    human: () => string | Promise<string>,
  ): Promise<void>;
}

/** `--dry-run` waits for the whole synthesis (a long text takes minutes). */
const DRY_RUN_TIMEOUT_MS = 30 * 60_000;

function humanSpeak(data: SpeakAccepted | SpeakDryRun): string {
  if ("dryRun" in data) {
    const lines = data.parts.map(
      (p, i) => `part ${i + 1}: ${p.path} (${p.seconds} s, ${Math.round(p.bytes / 1024)} kB, ${p.engine})`,
    );
    return [
      ...lines,
      `engine: ${data.engine}; time: ${(data.elapsedMs / 1000).toFixed(1)} s; nothing was sent (dry-run)`,
    ].join("\n");
  }
  return `Accepted: ${data.parts} part(s), about ${Math.round(data.estimatedSeconds)} s of audio, engine ${data.engine}. The voice note arrives in your own chat.`;
}

const registerSpeak: CliRegistrar = (program, ctx) => {
  program
    .command("speak")
    .description("read a message of your own chat (or a text) aloud as a voice note sent to your own chat")
    .option("--text <text>", "text to read aloud")
    .option("--message-id <id>", "id of a message of your own chat to read aloud")
    .option("--voice <voice>", "voice of the configured model")
    .option("--speed <speed>", `speed, ${TTS_SPEED_MIN} to ${TTS_SPEED_MAX}`)
    .option("--no-whole-reply", "read only the quoted part of a split answer")
    .option("--dry-run", "generate the OGG without sending; print path, time and engine")
    .action(async (opts: Record<string, unknown>, command: Command) => {
      const api = (await ctx.api()) as Partial<ModuleCaller>;
      if (typeof api.callModule !== "function")
        throw new WaError("UNSUPPORTED", "speak needs the daemon (callModule is not available).");
      const input: Record<string, unknown> = {};
      if (typeof opts.text === "string") input.text = opts.text;
      if (typeof opts.messageId === "string") input.messageId = opts.messageId;
      if (typeof opts.voice === "string") input.voice = opts.voice;
      if (typeof opts.speed === "string") input.speed = Number(opts.speed);
      if (opts.wholeReply === false) input.wholeReply = false;
      if (opts.dryRun === true) input.dryRun = true;
      const data = await api.callModule<SpeakAccepted | SpeakDryRun>(
        "speak",
        input,
        ...(input.dryRun ? [DRY_RUN_TIMEOUT_MS] : []),
      );
      const json = Boolean(command.optsWithGlobals().json);
      await ctx.emit({ args: [], opts, json }, data, () => humanSpeak(data));
    });
};

export const ttsModule: AssistantModuleDescriptor<CliRegistrar> = {
  name: "tts",
  rpcRoutes: {
    speak: {
      schema: speakInput,
      // No `mcp` actor: the route sends to WhatsApp without going through the policy mode (fixed destination, the
      // account owner), and no generic MCP client gains sending through it (same rule as the session routes).
      actors: ["cli", "assistant"],
      async call(input, ctx) {
        return speak(speakInput.parse(input), ctx);
      },
    },
  },
  mcpTools: [
    {
      name: "wa_speak",
      title: "Speak to the owner",
      description:
        "Send the owner a voice note (Brazilian Portuguese, generated locally) in their own chat. Pass exactly one of messageId (a message of their own chat, usually hop 1 of <quoted_chain>; the daemon reads the text itself and joins the parts of a split answer) or text (written for listening). Answers at once with the number of parts; the daemon generates and sends the audio in the background, quoting the message.",
      inputSchema: speakToolInput,
      rpcMethod: "speak",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
  ],
  cliCommands: [registerSpeak],
};
