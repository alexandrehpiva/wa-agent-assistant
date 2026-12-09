import { describe, expect, it } from "vitest";
import { MacNineRouterKeychain } from "../../src/secrets/ninerouter-keychain.js";
import { FakeSecurityRunner } from "../helpers/fake-keychain.js";

describe("NineRouter Keychain", () => {
  it("Given an API key, When written and read back, Then the key round-trips and never appears in argv", () => {
    const runner = new FakeSecurityRunner();
    const keychain = new MacNineRouterKeychain(runner.run);
    const secret = "nr-test-key-abcdef";
    keychain.write(secret);
    expect(keychain.read()).toBe(secret);
    expect(runner.allArgv()).not.toContain(secret);
    const writeCall = runner.calls.find((c) => c.stdin !== undefined);
    expect(writeCall?.stdin).toBeDefined();
    if (writeCall?.stdin) expect(writeCall.stdin).not.toContain(secret);
  });
});
