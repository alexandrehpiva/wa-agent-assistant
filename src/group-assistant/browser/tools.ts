/**
 * MCP tools of the group browser: names, schemas and dispatch. The set is CLOSED and the same as the profile's
 * (`GROUP_BROWSER_TOOL_NAMES`); there is no `eval`, `run-code`, download, upload, cookie, storage or network tool.
 * Each tool only calls one `BrowserSession` action.
 */
import { z } from "zod";
import { GROUP_BROWSER_TOOL_NAMES } from "../../agent/runner/launch-profile.js";
import { type BrowserSession, BrowserToolError } from "./session.js";

type ToolName = (typeof GROUP_BROWSER_TOOL_NAMES)[number];

interface ToolSpec {
  description: string;
  schema: z.ZodType;
  /** JSON Schema handed to the MCP client (written by hand: simple and stable). */
  input: Record<string, unknown>;
  run(session: BrowserSession, args: never): Promise<string>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const BROWSER_TOOLS: Readonly<Record<ToolName, ToolSpec>> = {
  browser_open: {
    description:
      "Open a public http(s) page in the headless browser (current tab) and return its url and title. Private networks, file:, payment and checkout pages are refused.",
    schema: z.strictObject({ url: z.string().min(1).max(2000) }),
    input: obj({ url: { type: "string", description: "Absolute http(s) URL" } }, ["url"]),
    run: (s, a: { url: string }) => s.open(a.url),
  },
  browser_snapshot: {
    description:
      "Read the current page: visible text, interactive elements with refs (e1, e2...), and large image URLs. Call it after opening or changing a page; refs are valid until the next snapshot.",
    schema: z.strictObject({}),
    input: obj({}),
    run: (s) => s.snapshot(),
  },
  browser_click: {
    description:
      "Click the element with this ref from the last browser_snapshot (button, link, option, checkbox).",
    schema: z.strictObject({ ref: z.string().max(8) }),
    input: obj({ ref: { type: "string", description: "Ref such as e12" } }, ["ref"]),
    run: (s, a: { ref: string }) => s.click(a.ref),
  },
  browser_type: {
    description:
      "Type text into the input with this ref (for example a postal code field), optionally pressing Enter. Password and card fields are refused.",
    schema: z.strictObject({
      ref: z.string().max(8),
      text: z.string().max(300),
      submit: z.boolean().optional(),
    }),
    input: obj(
      {
        ref: { type: "string" },
        text: { type: "string" },
        submit: { type: "boolean", description: "Press Enter after typing" },
      },
      ["ref", "text"],
    ),
    run: (s, a: { ref: string; text: string; submit?: boolean }) => s.type(a.ref, a.text, a.submit === true),
  },
  browser_scroll: {
    description: "Scroll the page by screens (1 to 5).",
    schema: z.strictObject({
      direction: z.enum(["down", "up"]),
      pages: z.number().int().min(1).max(5).optional(),
    }),
    input: obj(
      {
        direction: { type: "string", enum: ["down", "up"] },
        pages: { type: "integer", minimum: 1, maximum: 5 },
      },
      ["direction"],
    ),
    run: (s, a: { direction: "down" | "up"; pages?: number }) => s.scroll(a.direction, a.pages ?? 1),
  },
  browser_wait: {
    description:
      'Wait up to 10 seconds, or until a piece of text appears, or until an element matching a CSS selector is visible (for example after opening a postal code or location popover: selector "input[name=postalCode]" or text "Postal code").',
    schema: z.strictObject({
      seconds: z.number().min(1).max(10).optional(),
      text: z.string().max(100).optional(),
      selector: z.string().max(200).optional(),
    }),
    input: obj({
      seconds: { type: "number" },
      text: { type: "string" },
      selector: { type: "string", description: "CSS selector, only read to check visibility" },
    }),
    run: (s, a: { seconds?: number; text?: string; selector?: string }) =>
      s.wait(a.seconds ?? 3, a.text, a.selector),
  },
  browser_screenshot: {
    description:
      "Take a screenshot of the visible page. Returns an id (screenshot:...) that can be used as the url of a <send_photo> line to post it in the group.",
    schema: z.strictObject({}),
    input: obj({}),
    run: (s) => s.capture(),
  },
  browser_back: {
    description: "Go back to the previous page of the current tab.",
    schema: z.strictObject({}),
    input: obj({}),
    run: (s) => s.back(),
  },
  browser_tabs: {
    description: "List, open (with a url), select or close tabs (at most 3).",
    schema: z.strictObject({
      action: z.enum(["list", "new", "select", "close"]),
      index: z.number().int().min(0).max(5).optional(),
      url: z.string().max(2000).optional(),
    }),
    input: obj(
      {
        action: { type: "string", enum: ["list", "new", "select", "close"] },
        index: { type: "integer" },
        url: { type: "string" },
      },
      ["action"],
    ),
    run: (s, a: { action: "list" | "new" | "select" | "close"; index?: number; url?: string }) =>
      s.tabsAction(a.action, a.index, a.url),
  },
};

export function toolList(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  return GROUP_BROWSER_TOOL_NAMES.map((name) => ({
    name,
    description: BROWSER_TOOLS[name].description,
    inputSchema: BROWSER_TOOLS[name].input,
  }));
}

export interface ToolResult {
  text: string;
  isError: boolean;
}

/** Runs a tool by name; a name outside the set or invalid arguments become an error, never an action. */
export async function callTool(session: BrowserSession, name: string, rawArgs: unknown): Promise<ToolResult> {
  if (!(GROUP_BROWSER_TOOL_NAMES as readonly string[]).includes(name))
    return { text: `unknown tool: ${name.slice(0, 40)}`, isError: true };
  const spec = BROWSER_TOOLS[name as ToolName];
  const parsed = spec.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) return { text: "invalid arguments", isError: true };
  try {
    return { text: await spec.run(session, parsed.data as never), isError: false };
  } catch (error) {
    if (error instanceof BrowserToolError) return { text: error.message, isError: true };
    return { text: "the browser failed on this action", isError: true };
  }
}
