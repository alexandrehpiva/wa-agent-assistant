import { z } from "zod";

/** The server always binds here; it is not configurable (ADR 0004). */
export const LISTEN_HOST = "127.0.0.1";

export const SUPPORTED_LANGUAGES = ["pt-BR", "en"] as const;

const port = z.number().int().min(1024).max(65535);
const positiveInt = z.number().int().positive();

/**
 * `host` or `host:port` of an extra address the panel answers to (ADR 0005): a lowercase DNS name with at
 * least one dot, no scheme, path or wildcard, and an optional port.
 */
const REMOTE_HOST =
  /^(?=.{3,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;

const remoteHost = z
  .string()
  .regex(REMOTE_HOST, "Use a lowercase DNS name with an optional port, like name.example.ts.net:10000")
  .refine((value) => {
    const port = value.split(":")[1];
    return port === undefined || (Number(port) >= 1 && Number(port) <= 65535);
  }, "The port must be between 1 and 65535");

/** Login name of a Tailscale user (an e-mail-like string), lowercase, no wildcard. */
const tailnetLogin = z
  .string()
  .regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+$/, "Use a lowercase Tailscale login name, like name@example.com");

const classifierSchema = z.strictObject({
  command: z.string().min(1).default("claude"),
  model: z.string().min(1).default("haiku"),
  timeoutMs: positiveInt.default(120_000),
  batchSize: positiveInt.default(20),
  debounceMs: z.number().int().min(0).default(15_000),
});

const ingestSchema = z.strictObject({
  pollTimeoutMs: positiveInt.default(30_000),
  backfillHours: positiveInt.default(48),
  backfillMax: positiveInt.default(300),
  reviewIntervalMs: positiveInt.default(1_800_000),
  reviewIdleMs: positiveInt.default(600_000),
  retryBaseMs: positiveInt.default(2_000),
  retryMaxMs: positiveInt.default(60_000),
});

export const configSchema = z.strictObject({
  port: port.default(4310),
  mongoPort: port.default(27027),
  /** Path of the daemon's unix socket. Only the path: the panel never reads files of the assistant. */
  daemonSocket: z.string().min(1).optional(),
  /**
   * Extra `host[:port]` values accepted in `Host` and, as `https://host[:port]`, in `Origin`, for access through
   * an HTTPS proxy such as `tailscale serve`. An exact list, no wildcards. Empty by default (ADR 0005).
   */
  remoteHosts: z.array(remoteHost).max(5).default([]),
  /**
   * Tailscale logins treated as the owner when `tailscale serve` vouches for them (ADR 0005). An exact list,
   * no wildcards. Empty by default: the identity sign-in is off.
   */
  tailnetOwnerLogins: z.array(tailnetLogin).max(5).default([]),
  language: z.enum(SUPPORTED_LANGUAGES).default("pt-BR"),
  classifier: classifierSchema.prefault({}),
  ingest: ingestSchema.prefault({}),
});

export type Config = Omit<z.infer<typeof configSchema>, "daemonSocket"> & { daemonSocket: string };
