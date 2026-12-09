import { describe, expect, it } from "vitest";
import { encodeWorkspaceSlug, resolveWorkspaceFromSlug } from "../../src/cursor-sessions/project-path.js";

describe("encodeWorkspaceSlug", () => {
  it("Given a vault path with spaces and a dash, When encoded, Then it matches the Cursor project slug", () => {
    const slug = encodeWorkspaceSlug("/Users/jane/Documents/Example Vault/Notes");
    expect(slug).toBe("Users-jane-Documents-Example-Vault-Notes");
  });

  it("Given candidates, When resolving a slug, Then the matching workspace is returned", () => {
    const vault = "/Users/jane/Documents/Example Vault/Notes";
    const hit = resolveWorkspaceFromSlug(encodeWorkspaceSlug(vault), ["/Users/jane/Projects/other", vault]);
    expect(hit).toBe(vault);
  });

  it("Given no matching candidate, When resolving, Then null is returned", () => {
    expect(resolveWorkspaceFromSlug("Users-nobody", ["/tmp"])).toBeNull();
  });
});
