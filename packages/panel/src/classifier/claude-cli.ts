/**
 * `ClassifierPort` that runs the `claude` CLI once per batch, with no tools at all (ADR 0003). The messages go to
 * the model on stdin so they never show in the process list; argv carries only fixed flags and the instructions.
 */
import { z } from "zod";
import {
  type ClassifierInput,
  type ClassifierOutput,
  type ClassifierPort,
  classifierOutputSchema,
} from "../contracts/ports.js";
import { parseClassifierStdout } from "./envelope.js";
import { ClassifierRunError } from "./errors.js";
import { runCommand } from "./process.js";
import { buildSystemPrompt, buildUserContent } from "./prompt.js";

export interface ClaudeCliClassifierOptions {
  /** Executable to run (default `claude`). */
  command?: string;
  /** Model alias or id (default `haiku`). */
  model?: string;
  /** Deadline of one run, in ms (default 180000). */
  timeoutMs?: number;
  /** Language of the generated text, used when the input does not carry one (default `pt-BR`). */
  language?: string;
  /** Extra arguments appended after the fixed ones. */
  extraArgs?: string[];
}

/** The schema given to the model. The CLI validates against draft-07 and rejects the `$schema` key zod adds. */
const OUTPUT_JSON_SCHEMA = JSON.stringify(
  Object.fromEntries(
    Object.entries(z.toJSONSchema(classifierOutputSchema)).filter(([key]) => key !== "$schema"),
  ),
);

const STDERR_EXCERPT_CHARS = 200;

export class ClaudeCliClassifier implements ClassifierPort {
  private readonly command: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly language: string;
  private readonly extraArgs: string[];

  constructor(options: ClaudeCliClassifierOptions = {}) {
    this.command = options.command ?? "claude";
    this.model = options.model ?? "haiku";
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.language = options.language ?? "pt-BR";
    this.extraArgs = options.extraArgs ?? [];
  }

  async classify(input: ClassifierInput): Promise<ClassifierOutput> {
    const language = input.language || this.language;
    const result = await runCommand({
      command: this.command,
      args: this.buildArgs(buildSystemPrompt(language, input.mode)),
      stdin: buildUserContent({ ...input, language }),
      timeoutMs: this.timeoutMs,
    });
    if (result.timedOut)
      throw new ClassifierRunError(`no answer within ${this.timeoutMs} ms, process killed`);
    if (result.exitCode !== 0) {
      const how =
        result.exitCode === null ? `signal ${result.signal ?? "unknown"}` : `exit code ${result.exitCode}`;
      const excerpt = result.stderr.trim().slice(0, STDERR_EXCERPT_CHARS);
      throw new ClassifierRunError(excerpt === "" ? how : `${how}: ${excerpt}`);
    }
    return parseClassifierStdout(result.stdout);
  }

  private buildArgs(systemPrompt: string): string[] {
    return [
      "-p",
      "--output-format",
      "json",
      "--json-schema",
      OUTPUT_JSON_SCHEMA,
      "--model",
      this.model,
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--permission-mode",
      "dontAsk",
      "--system-prompt",
      systemPrompt,
      ...this.extraArgs,
    ];
  }
}
