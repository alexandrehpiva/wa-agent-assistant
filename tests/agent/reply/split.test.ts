import { describe, expect, it } from "vitest";
import { splitReply } from "../../../src/agent/reply/split.js";

const PREFIX = "🤖 ";

describe("splitReply", () => {
  it("Given a short text when splitting then a single part without marker", () => {
    expect(splitReply("hello world", { prefix: PREFIX })).toEqual({
      bodies: ["hello world"],
      truncatedChars: 0,
    });
  });

  it("Given blank text when splitting then no parts", () => {
    expect(splitReply("  \n ").bodies).toEqual([]);
  });

  it("Given 10000 chars of paragraphs when splitting then 4 parts with (i/n) and each part fits", () => {
    const text = Array.from({ length: 100 }, (_, i) => `Paragraph ${i} ${"x".repeat(88)}`).join("\n\n");
    const { bodies, truncatedChars } = splitReply(text, { prefix: PREFIX });
    expect(text.length).toBeGreaterThan(9500);
    expect(bodies).toHaveLength(4);
    expect(truncatedChars).toBe(0);
    bodies.forEach((b, i) => {
      expect(b.endsWith(` (${i + 1}/4)`)).toBe(true);
      expect(PREFIX.length + b.length).toBeLessThanOrEqual(3000);
    });
  });

  it("Given paragraph boundaries when splitting then parts end on a paragraph, not mid-word", () => {
    const text = Array.from({ length: 60 }, (_, i) => `par${i} ${"y".repeat(90)}`).join("\n\n");
    const { bodies } = splitReply(text, { prefix: PREFIX });
    for (const b of bodies) expect(b.replace(/ \(\d\/\d\)$/, "")).toMatch(/y$/);
  });

  it("Given no whitespace at all when splitting then hard cuts keep every part within the limit and lose nothing", () => {
    const text = "z".repeat(7000);
    const { bodies } = splitReply(text, { prefix: PREFIX });
    const joined = bodies.map((b) => b.replace(/ \(\d\/\d\)$/, "")).join("");
    expect(joined).toBe(text);
    for (const b of bodies) expect(PREFIX.length + b.length).toBeLessThanOrEqual(3000);
  });

  it("Given more than 6 parts of content when splitting then 6 parts and a truncation notice with the exact remainder", () => {
    const text = Array.from({ length: 400 }, (_, i) => `linha ${i} ${"w".repeat(80)}`).join("\n");
    const { bodies, truncatedChars } = splitReply(text, { prefix: PREFIX });
    expect(bodies).toHaveLength(6);
    expect(truncatedChars).toBeGreaterThan(0);
    expect(bodies[5]).toContain(`[truncated: ${truncatedChars} more characters; ask me to continue]`);
    expect(bodies[5]?.endsWith(" (6/6)")).toBe(true);
    for (const b of bodies) expect(PREFIX.length + b.length).toBeLessThanOrEqual(3000);
    // What was kept plus what was cut covers the original text (not counting line breaks and markers).
    const kept = bodies
      .map((b, i) => b.replace(/ \(\d\/6\)$/, "").replace(i === 5 ? /\n\[truncated:.*$/s : /$^/, ""))
      .join("")
      .replace(/\s+/g, "").length;
    const total = text.replace(/\s+/g, "").length;
    expect(kept).toBeLessThanOrEqual(total);
    expect(total - kept).toBeLessThanOrEqual(truncatedChars);
  });

  it("Given a code block that must be cut when splitting then every part has balanced fences", () => {
    const code = Array.from({ length: 400 }, (_, i) => `const v${i} = ${i};`).join("\n");
    const text = `Veja:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nFim.`;
    const { bodies } = splitReply(text, { prefix: PREFIX });
    expect(bodies.length).toBeGreaterThan(1);
    for (const b of bodies) expect((b.match(/```/g) ?? []).length % 2).toBe(0);
    expect(bodies[1]?.startsWith("```ts\n")).toBe(true);
  });

  it("Given a fence that fits in the next part when splitting then it moves whole to that part", () => {
    const intro = `${"a".repeat(2700)}\n\n`;
    const block = `\`\`\`\n${"b\n".repeat(200)}\`\`\``;
    const { bodies } = splitReply(`${intro}${block}`, { prefix: PREFIX });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toContain("```");
    expect(bodies[1]?.startsWith("```")).toBe(true);
  });

  it("Given emoji at the cut point when splitting then no lone surrogate is produced", () => {
    const { bodies } = splitReply("😀".repeat(3000), { prefix: PREFIX });
    for (const b of bodies)
      expect(b).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });

  it("Given custom limits when splitting then they are honored", () => {
    const text = Array.from({ length: 40 }, (_, i) => `palavra${i}`).join(" ");
    const { bodies, truncatedChars } = splitReply(text, { maxPartChars: 120, maxParts: 3, prefix: "" });
    expect(bodies).toHaveLength(3);
    expect(truncatedChars).toBeGreaterThan(0);
    for (const b of bodies) expect(b.length).toBeLessThanOrEqual(120);
  });
});
