import { afterEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import type { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, build, GROUP } from "./helpers.js";

const stores: SqliteStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function engine(allowed: string[], opts: Parameters<typeof build>[1] & { allowGroups?: boolean } = {}) {
  const b = build({ mode: "send", allowedRecipients: allowed, allowGroups: opts.allowGroups ?? false }, opts);
  stores.push(b.store);
  return b.engine;
}

function errorOf(fn: () => void): WaError {
  try {
    fn();
  } catch (e) {
    return e as WaError;
  }
  throw new Error("expected denial");
}

describe("recipient allowlist", () => {
  it("given an empty allowlist, when checking, then it fails closed naming the config key", () => {
    const error = errorOf(() => engine([]).assertRecipientAllowed(ANA));
    expect(error.code).toBe("POLICY_DENIED");
    expect(error.message).toContain("policy.allowedRecipients");
  });

  it("given a phone entry with formatting, when checking the user JID, then it matches", () => {
    expect(() => engine(["+55 (11) 99999-0001"]).assertRecipientAllowed(ANA)).not.toThrow();
  });

  it("given a JID entry, when checking @c.us or device-suffixed forms, then they match", () => {
    const e = engine([ANA]);
    expect(() => e.assertRecipientAllowed("5511999990001@c.us")).not.toThrow();
    expect(() => e.assertRecipientAllowed("5511999990001:12@s.whatsapp.net")).not.toThrow();
    expect(() => e.assertRecipientAllowed("5511999990001:3@c.us")).not.toThrow();
  });

  it("given a @c.us entry, when checking the s.whatsapp.net form, then it matches", () => {
    expect(() => engine(["5511999990001@c.us"]).assertRecipientAllowed(ANA)).not.toThrow();
  });

  it("given an allowlist entry WITH the 9th digit, when the recipient lacks it (legacy form), then it matches", () => {
    expect(() =>
      engine(["5511999990001"]).assertRecipientAllowed("551199990001@s.whatsapp.net"),
    ).not.toThrow();
    expect(() => engine([ANA]).assertRecipientAllowed(ANA)).not.toThrow();
  });

  it("given an allowlist entry WITHOUT the 9th digit, when the recipient has a 9 added, then it is denied (one direction only)", () => {
    const e = engine(["551199990001"]);
    expect(() => e.assertRecipientAllowed("551199990001@s.whatsapp.net")).not.toThrow();
    expect(() => e.assertRecipientAllowed(ANA)).toThrow(/allowedRecipients/);
    // Also applies to an entry in JID form.
    expect(() => engine(["551199990001@s.whatsapp.net"]).assertRecipientAllowed(ANA)).toThrow();
  });

  it("given a landline-looking number with 12 digits, when a mobile with the same prefix and a 9 is checked, then it is not admitted", () => {
    expect(() => engine(["551133334444"]).assertRecipientAllowed("5511933334444@s.whatsapp.net")).toThrow();
  });

  it("given a different number, when checking, then it is denied and the phone is masked", () => {
    const error = errorOf(() =>
      engine(["5511999990001"]).assertRecipientAllowed("5511888880002@s.whatsapp.net"),
    );
    expect(error.message).toContain("5511****0002");
    expect(error.message).not.toContain("5511888880002");
  });

  it("given a non-Brazilian number, when the 9th-digit rule does not apply, then only the exact number matches", () => {
    const e = engine(["14155550123"]);
    expect(() => e.assertRecipientAllowed("14155550123@s.whatsapp.net")).not.toThrow();
    expect(() => e.assertRecipientAllowed("1415555123@s.whatsapp.net")).toThrow();
  });

  it("given a group JID, when groups are disabled, then it is denied with the allowGroups hint", () => {
    const error = errorOf(() => engine([GROUP], { allowGroups: false }).assertRecipientAllowed(GROUP));
    expect(error.message).toContain("policy.allowGroups");
  });

  it("given allowGroups but a group not listed, when checking, then it is denied", () => {
    const e = engine([ANA], { allowGroups: true });
    expect(() => e.assertRecipientAllowed(GROUP)).toThrow(/policy\.allowedRecipients/);
  });

  it("given allowGroups and the group listed, when checking, then it is allowed", () => {
    expect(() => engine([GROUP], { allowGroups: true }).assertRecipientAllowed(GROUP)).not.toThrow();
  });

  it("given a declared group kind, when the JID is a user JID, then the stricter group rule applies", () => {
    expect(() => engine([ANA], { allowGroups: false }).assertRecipientAllowed(ANA, "group")).toThrow(
      /policy\.allowGroups/,
    );
  });

  it("given a group entry, when a user JID is checked, then a group entry does not authorize users", () => {
    expect(() => engine([GROUP], { allowGroups: true }).assertRecipientAllowed(ANA)).toThrow();
  });

  it.each([["status@broadcast"], ["123@broadcast"], ["123@newsletter"], ["abc@weird.server"], ["not-a-jid"]])(
    "given the destination %s, when checking, then it is always denied",
    (jid) => {
      expect(() => engine([ANA, jid], { allowGroups: true }).assertRecipientAllowed(jid)).toThrow(WaError);
    },
  );

  it("given a @lid recipient without resolver, when checking, then it is denied explaining the lid", () => {
    const error = errorOf(() => engine([ANA]).assertRecipientAllowed("99887766@lid"));
    expect(error.message).toContain("@lid");
  });

  it("given a @lid recipient, when the resolver maps it to an allowlisted phone, then it is allowed", () => {
    const resolveAlias = (jid: string) => (jid === "99887766@lid" ? [ANA] : []);
    expect(() => engine([ANA], { resolveAlias }).assertRecipientAllowed("99887766@lid")).not.toThrow();
  });

  it("given a @lid recipient, when the resolver maps to a non-listed phone, then it is denied", () => {
    const resolveAlias = () => ["5511888880002@s.whatsapp.net"];
    expect(() => engine([ANA], { resolveAlias }).assertRecipientAllowed("99887766@lid")).toThrow();
  });

  it("given a @lid entry in the allowlist, when the recipient is that lid, then it is allowed", () => {
    expect(() => engine(["99887766@lid"]).assertRecipientAllowed("99887766@lid")).not.toThrow();
  });

  it("given a phone recipient whose alias is an allowlisted lid, when checking, then it is allowed", () => {
    const resolveAlias = () => ["99887766@lid"];
    expect(() => engine(["99887766@lid"], { resolveAlias }).assertRecipientAllowed(ANA)).not.toThrow();
  });

  it("given a wildcard entry, when building the engine, then it never authorizes anyone", () => {
    expect(() => engine(["*"]).assertRecipientAllowed(ANA)).toThrow();
  });
});

describe("conditional group release", () => {
  function groupEngine(allowed: string[], allowGroups: boolean, confirmation: "always" | "off") {
    const b = build({
      mode: "send",
      allowedRecipients: allowed,
      allowGroups,
      groupSendConfirmation: confirmation,
    });
    stores.push(b.store);
    return b.engine;
  }

  it("Given allowGroups and confirmation always, when the caller confirms each send to a group outside the allowlist, then it is denied with the per-group instruction", () => {
    const e = groupEngine([ANA], true, "always");
    expect(e.groupSendConfirmationRequired()).toBe(true);
    expect(() => e.assertRecipientAllowed(GROUP, "group", { ownerConfirmsEach: true })).toThrow(
      /list of allowed groups.*wa policy allow/,
    );
  });

  it("Given a group in the allowlist and confirmation always, when the caller confirms each send, then it passes", () => {
    const e = groupEngine([ANA, GROUP], true, "always");
    expect(() => e.assertRecipientAllowed(GROUP, "group", { ownerConfirmsEach: true })).not.toThrow();
  });

  it("Given confirmation always, when the caller does not confirm (presence, invite link), then the group still needs the allowlist", () => {
    const e = groupEngine([ANA], true, "always");
    expect(() => e.assertRecipientAllowed(GROUP, "group")).toThrow(/policy\.allowedRecipients/);
  });

  it("Given allowGroups false, when the caller confirms each send, then groups stay denied", () => {
    const e = groupEngine([ANA, GROUP], false, "always");
    expect(e.groupSendConfirmationRequired()).toBe(false);
    expect(
      errorOf(() => e.assertRecipientAllowed(GROUP, "group", { ownerConfirmsEach: true })).details,
    ).toMatchObject({ reason: "groups_disabled" });
  });

  it("Given confirmation off, when the caller confirms each send, then the allowlist is required as before", () => {
    const e = groupEngine([ANA], true, "off");
    expect(e.groupSendConfirmationRequired()).toBe(false);
    expect(() => e.assertRecipientAllowed(GROUP, "group", { ownerConfirmsEach: true })).toThrow(
      /policy\.allowedRecipients/,
    );
  });

  it("Given the confirmation flag, when the target is a person, then the allowlist still decides", () => {
    const e = groupEngine([], true, "always");
    expect(() => e.assertRecipientAllowed(ANA, "user", { ownerConfirmsEach: true })).toThrow();
  });
});
