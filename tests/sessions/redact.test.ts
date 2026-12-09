import { describe, expect, it } from "vitest";
import { createRedactor } from "../../src/sessions/redact.js";

describe("sessions redactor: secrets said in prose", () => {
  const redact = createRedactor();

  it("Given a password stated in a sentence, when redacting, then the value is replaced and counted", () => {
    const out = redact("my password is hunter22x, keep it safe");
    expect(out.text).toBe("my password is [redacted:secret_in_prose], keep it safe");
    expect(out.count).toBe(1);
  });

  it("Given Portuguese phrasing, when redacting, then the value is replaced", () => {
    expect(redact("a senha é abc123xyz").text).toBe("a senha é [redacted:secret_in_prose]");
    expect(redact("senha: minhasenha99").text).toContain("[redacted:credential]");
  });

  it("Given ordinary sentences that mention the words, when redacting, then they are unchanged", () => {
    for (const text of ["the token is expired", "my password is too weak", "a senha é forte"]) {
      expect(redact(text)).toEqual({ text, count: 0 });
    }
  });
});

describe("sessions redactor: env files and JSON dumps (security review B)", () => {
  const redact = createRedactor();

  it.each([
    ["GITHUB_TOKEN=abcd1234efgh", "GITHUB_TOKEN="],
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG", "AWS_SECRET_ACCESS_KEY="],
    ["client_secret: s3cr3tvalue", "client_secret: "],
    ["DB_PASSWORD=hunter2", "DB_PASSWORD="],
    ['{"access_token": "abc123"}', '"access_token": '],
    ['{"api_key":"zzz999"}', '"api_key":'],
  ])("Given %j, when redacting, then the value is hidden and the key stays", (text, head) => {
    const out = redact(text);
    expect(out.text).toContain(`${head}[redacted:credential]`);
    expect(out.text).not.toMatch(/abcd1234|wJalr|s3cr3t|hunter2|abc123|zzz999/);
    expect(out.count).toBeGreaterThan(0);
  });

  it("Given a multi-line .env dump, when redacting, then every secret line is hidden", () => {
    const out = redact("PORT=3000\nGITHUB_TOKEN=abcd1234efgh\nDB_PASSWORD=hunter2\nNAME=demo");
    expect(out.text).toBe(
      "PORT=3000\nGITHUB_TOKEN=[redacted:credential]\nDB_PASSWORD=[redacted:credential]\nNAME=demo",
    );
  });
});
