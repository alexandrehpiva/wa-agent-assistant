/**
 * Environment of the children (transcriber and voice worker): only what is needed passes, and nothing that looks
 * like a secret, not even inside the cache prefixes (`HF_TOKEN` starts with `HF_`).
 */
import { describe, expect, it } from "vitest";
import { minimalEnv, withoutSecrets } from "../../src/audio/run-process.js";

describe("minimalEnv", () => {
  it("Given a Hugging Face token in the daemon environment when building the child environment then the token does not pass", () => {
    const env = minimalEnv({
      PATH: "/usr/bin",
      HF_HOME: "/h",
      HF_TOKEN: "hf_secret",
      HF_TOKEN_PATH: "/home/x/.cache/huggingface/token",
      HUGGING_FACE_HUB_TOKEN: "hf_old",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HF_HOME: "/h" });
  });

  it("Given secret-like names under the allowed prefixes when building then *_TOKEN, *_SECRET, *_KEY and *_PASSWORD are dropped", () => {
    const env = minimalEnv({
      WHISPER_API_KEY: "k",
      TRANSFORMERS_SECRET: "s",
      TORCH_PASSWORD: "p",
      XDG_SESSION_TOKEN: "t",
      HF_hub_token: "lower",
    });
    expect(env).toEqual({});
  });

  it("Given the cache and locale variables when building then they still pass", () => {
    const source = {
      PATH: "/usr/bin",
      HOME: "/home/x",
      LANG: "pt_BR.UTF-8",
      HF_HOME: "/h",
      HF_HUB_OFFLINE: "1",
      HF_HUB_CACHE: "/h/hub",
      WHISPER_MODEL: "small",
      TRANSFORMERS_OFFLINE: "1",
      TORCH_HOME: "/t",
      XDG_CACHE_HOME: "/c",
    };
    expect(minimalEnv({ ...source, OTHER: "x", ANTHROPIC_API_KEY: "k" })).toEqual(source);
  });
});

describe("withoutSecrets", () => {
  it("Given an environment given by the caller when cleaning then only the secret-like names leave", () => {
    expect(withoutSecrets({ FAKE_MODE: "ok", PATH: "/bin", HF_TOKEN: "x", DB_PASSWORD: "y" })).toEqual({
      FAKE_MODE: "ok",
      PATH: "/bin",
    });
  });
});
