import { describe, expect, it } from "vitest";
import { createRedactor, redactSecrets } from "../../../src/agent/reply/redactor.js";

// Synthetic values assembled from parts, so they do not look like real secrets to repository scans.
const SEED = "Zq8LmT2vXc9RbN4yWd7HkP3sFj6GaE5uYt1VoI0CnB8MxQ2zLr7DwK4hSg9JeA3p";
const b64 = (n: number): string => SEED.repeat(Math.ceil(n / SEED.length)).slice(0, n);
const POSITIVES: { type: string; text: string }[] = [
  { type: "anthropic_key", text: `key is ${"sk-" + "ant-api03-"}${b64(40)} ok` },
  { type: "openai_key", text: `OPENAI ${"sk-" + "proj-"}${b64(30)}` },
  { type: "aws_access_key_id", text: `id ${"AKIA" + "ABCDEFGHIJKLMNOP"} used` },
  { type: "github_token", text: `${"ghp" + "_"}${b64(36)}` },
  { type: "github_token", text: `${"github" + "_pat_"}${b64(60)}` },
  { type: "slack_token", text: `${"xox" + "b-"}1234567890-abcdefghij` },
  { type: "google_api_key", text: `${"AI" + "za"}${b64(35)}` },
  {
    type: "jwt",
    text: `${"eyJ" + "hbGciOiJIUzI1NiJ9"}.${"eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0"}.${b64(20)}`,
  },
  {
    type: "private_key",
    text: `-----BEGIN ${"OPENSSH "}PRIVATE KEY-----\n${b64(80)}\n-----END OPENSSH PRIVATE KEY-----`,
  },
  { type: "private_key", text: `-----BEGIN PRIVATE KEY-----\n${b64(80)}` },
  { type: "authorization_header", text: `Authorization: Bearer ${b64(32)}` },
  { type: "url_credentials", text: "clone https://deploy:hunter2hunter2@example.com/repo.git" },
  { type: "secret_assignment", text: "password: correct-horse-battery" },
  { type: "secret_assignment", text: 'API_KEY="abcd1234efgh"' },
  { type: "secret_assignment", text: "client_secret = qwertyuiop" },
  { type: "secret_in_prose", text: "my password is hunter22x, do not share" },
  { type: "secret_in_prose", text: "a senha é abc123xyz ok" },
  { type: "secret_in_prose", text: 'the PIN is "4821"' },
  { type: "secret_assignment", text: "senha: minhasenha99" },
  { type: "high_entropy_hex", text: `digest ${"0123456789abcdef".repeat(4)}` },
  { type: "high_entropy_base64", text: `blob ${b64(48)} end` },
];

const NEGATIVES = [
  "Meeting moved to 15:00, bring the printed agenda.",
  "The password policy requires twelve characters and a symbol.",
  "Remember to rotate the token next week.",
  "Use sk-learn style naming for the sklearn helper functions.",
  "The task-force-management-plan-for-quarterly-planning-review is ready.",
  "Commit e5a5c6c fixed the issue.",
  "https://example.com/path/to/resource?id=42",
  "Call me at 5511 9 1234-5678 tomorrow.",
  "```\nconst id = 'Zq8LmT2vXc9RbN4yWd7HkP3sFj6GaE5uYt1VoI0CnB8MxQ2z';\n```",
  "Authorization is required for this endpoint.",
  "the key idea: keep it simple",
  "the token is expired, ask for a new one",
  "my password is too weak",
  "a senha é forte o bastante",
];

describe("redactor", () => {
  describe("Given texts that contain secrets", () => {
    for (const [index, sample] of POSITIVES.entries()) {
      it(`when redacting positive #${index} (${sample.type}), then the secret is gone and counted`, () => {
        const result = redactSecrets(sample.text);
        expect(result.text).toContain(`[redacted:${sample.type}]`);
        expect(result.redactions).toBeGreaterThanOrEqual(1);
        expect(result.counts[sample.type]).toBeGreaterThanOrEqual(1);
      });
    }

    it("when redacting a key=value pair, then the key name stays and only the value is replaced", () => {
      expect(redactSecrets("password: correct-horse-battery").text).toBe(
        "password: [redacted:secret_assignment]",
      );
    });

    it("when a URL has credentials, then scheme and host survive", () => {
      const out = redactSecrets("https://deploy:hunter2hunter2@example.com/repo.git").text;
      expect(out).toBe("https://[redacted:url_credentials]@example.com/repo.git");
    });

    it("when the private key block is unterminated, then everything after BEGIN is dropped", () => {
      const out = redactSecrets(`before\n-----BEGIN PRIVATE KEY-----\nabc\ndef`).text;
      expect(out).toBe("before\n[redacted:private_key]");
    });
  });

  describe("Given ordinary texts", () => {
    for (const [index, text] of NEGATIVES.entries()) {
      it(`when redacting negative #${index}, then the text is unchanged`, () => {
        const result = redactSecrets(text);
        expect(result.text).toBe(text);
        expect(result.redactions).toBe(0);
      });
    }
  });

  describe("Given a high-entropy blob", () => {
    it("when it sits inside a code fence, then it is left alone", () => {
      const fenced = `\`\`\`\n${b64(48)}\n\`\`\``;
      expect(redactSecrets(fenced).text).toBe(fenced);
    });

    it("when a specific secret sits inside a code fence, then it is still redacted", () => {
      const out = redactSecrets(`\`\`\`\nAKIAABCDEFGHIJKLMNOP\n\`\`\``).text;
      expect(out).toContain("[redacted:aws_access_key_id]");
    });
  });

  describe("Given registered known secrets", () => {
    it("when the text contains the value, then it is replaced every time", () => {
      const redactor = createRedactor();
      redactor.registerSecret("run-token-1234567890");
      const result = redactor.redact("a run-token-1234567890 and again run-token-1234567890");
      expect(result.text).toBe("a [redacted:known_secret] and again [redacted:known_secret]");
      expect(result.counts.known_secret).toBe(2);
    });

    it("when the value is shorter than 8 characters, then it is not registered", () => {
      const redactor = createRedactor(["short"]);
      expect(redactor.redact("a short text").text).toBe("a short text");
    });

    it("when secrets are cleared, then the value passes through", () => {
      const redactor = createRedactor(["run-token-1234567890"]);
      redactor.clearSecrets();
      expect(redactor.redact("run-token-1234567890").redactions).toBe(0);
    });
  });

  it("Given already redacted text, when redacting again, then nothing changes (idempotent)", () => {
    const once = redactSecrets("password: correct-horse-battery and AKIAABCDEFGHIJKLMNOP").text;
    expect(redactSecrets(once).text).toBe(once);
  });

  it("Given a text with several secrets, when redacting, then the total equals the sum of the counts", () => {
    const r = redactSecrets("AKIAABCDEFGHIJKLMNOP and password: abcdefgh1 and AKIAABCDEFGHIJKLMNOQ");
    expect(r.redactions).toBe(Object.values(r.counts).reduce((a, b) => a + b, 0));
    expect(r.redactions).toBe(3);
  });
});

describe("keepUrls: a listing link is not masked", () => {
  const AD = `https://shop.example.com/search/${b64(48)}/`;

  it("Given a link with a long random segment, When redacting with keepUrls, Then the link comes out whole", () => {
    const result = redactSecrets(`See: ${AD} and also [listing](${AD})`, { keepUrls: true });
    expect(result.text).toBe(`See: ${AD} and also [listing](${AD})`);
    expect(result.redactions).toBe(0);
  });

  it("Given the same link, When redacting without the option, Then the entropy rule still applies", () => {
    expect(redactSecrets(`See: ${AD}`).text).toContain("[redacted:high_entropy_base64]");
  });

  it("Given a loose blob outside the link, When redacting with keepUrls, Then the blob is masked", () => {
    const result = redactSecrets(`${AD} and the code ${b64(48)}`, { keepUrls: true });
    expect(result.text).toContain(AD);
    expect(result.counts.high_entropy_base64).toBe(1);
  });

  it("Given a credential or named token inside the link, When redacting with keepUrls, Then it is still masked", () => {
    const text = redactSecrets(
      `https://deploy:hunter2hunter2@example.com/x https://example.com/?token=${b64(30)}`,
      { keepUrls: true },
    ).text;
    expect(text).toContain("[redacted:url_credentials]");
    expect(text).toContain("[redacted:secret_assignment]");
  });
});
