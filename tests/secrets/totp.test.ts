import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  counterAt,
  generateSeed,
  hotp,
  matchTotp,
  normalizeCode,
  totpAt,
} from "../../src/secrets/totp.js";

const compare = vi.hoisted(() => ({ calls: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      compare.calls += 1;
      return actual.timingSafeEqual(a, b);
    },
  };
});

/** SHA-1 seed from appendix B of RFC 6238 (ASCII "12345678901234567890"). */
const RFC_SEED = Buffer.from("12345678901234567890", "ascii");

describe("totp (RFC 6238, SHA-1, 6 digits, 30 s)", () => {
  beforeEach(() => {
    compare.calls = 0;
  });

  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ])("given the RFC 6238 vector at T=%i, when the code is computed, then it is %s", (seconds, expected) => {
    expect(totpAt(RFC_SEED, seconds * 1000)).toBe(expected);
  });

  it("given the RFC 4226 appendix D secret, when HOTP counters 0 and 1 are computed, then they match the vectors", () => {
    expect(hotp(RFC_SEED, 0)).toBe("755224");
    expect(hotp(RFC_SEED, 1)).toBe("287082");
  });

  it("given RFC 4648 vectors, when encoding and decoding base32, then they round trip without padding on output", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Encode(Buffer.from("fooba"))).toBe("MZXW6YTB");
    expect(base32Decode("MZXW6YTBOI")?.toString()).toBe("foobar");
    expect(base32Decode("mzxw 6ytb oi==")?.toString()).toBe("foobar");
    expect(base32Decode("MZXW1")).toBeNull();
    const seed = generateSeed();
    expect(seed).toHaveLength(20);
    expect(base32Decode(base32Encode(seed))?.equals(seed)).toBe(true);
  });

  it("given a seed, when the otpauth URI is built, then it carries the standard app parameters", () => {
    const uri = buildOtpauthUri(RFC_SEED, "owner");
    const parsed = new URL(uri);
    expect(parsed.protocol).toBe("otpauth:");
    expect(parsed.hostname).toBe("totp");
    expect(parsed.pathname).toBe("/WhatsApp%20Agent%20Assistant:owner");
    expect(parsed.searchParams.get("secret")).toBe(base32Encode(RFC_SEED));
    expect(parsed.searchParams.get("algorithm")).toBe("SHA1");
    expect(parsed.searchParams.get("digits")).toBe("6");
    expect(parsed.searchParams.get("period")).toBe("30");
    expect(parsed.searchParams.get("issuer")).toBe("WhatsApp Agent Assistant");
  });

  it("given typed input, when normalizing, then spaces go and anything but exactly 6 digits is refused", () => {
    expect(normalizeCode("483 920")).toBe("483920");
    expect(normalizeCode(" 48 39 20 ")).toBe("483920");
    expect(normalizeCode("48392")).toBeNull();
    expect(normalizeCode("4839201")).toBeNull();
    expect(normalizeCode("48392a")).toBeNull();
    expect(normalizeCode("４８３９２０")).toBeNull();
  });

  it("given codes of the previous, current and next step, when matching, then each is accepted with its counter and two steps away is not", () => {
    const now = 1_800_000_015_000;
    const counter = counterAt(now);
    expect(matchTotp(RFC_SEED, hotp(RFC_SEED, counter - 1), now)).toEqual({ counter: counter - 1 });
    expect(matchTotp(RFC_SEED, hotp(RFC_SEED, counter), now)).toEqual({ counter });
    expect(matchTotp(RFC_SEED, hotp(RFC_SEED, counter + 1), now)).toEqual({ counter: counter + 1 });
    expect(matchTotp(RFC_SEED, hotp(RFC_SEED, counter + 2), now)).toBeNull();
    expect(matchTotp(RFC_SEED, hotp(RFC_SEED, counter - 2), now)).toBeNull();
  });

  it("given a match on the first of the three steps, when matching, then all three are still compared in constant time", () => {
    const now = 1_800_000_015_000;
    matchTotp(RFC_SEED, hotp(RFC_SEED, counterAt(now) - 1), now);
    expect(compare.calls).toBe(3);
    compare.calls = 0;
    matchTotp(RFC_SEED, "000000", now);
    expect(compare.calls).toBe(3);
  });

  it("given a malformed code, when matching, then it is rejected before any comparison", () => {
    expect(matchTotp(RFC_SEED, "12345", 0)).toBeNull();
    expect(compare.calls).toBe(0);
  });
});
