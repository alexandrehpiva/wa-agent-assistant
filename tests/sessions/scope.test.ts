import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionsError } from "../../src/sessions/errors.js";
import { globToRegExp, SessionScope } from "../../src/sessions/scope.js";
import { FakeSessionsDir } from "../helpers/fake-sessions-dir.js";

describe("globToRegExp", () => {
  it("Given the default deny patterns when matching then .ssh and secrets paths match at any depth", () => {
    const ssh = globToRegExp("**/.ssh/**");
    const secrets = globToRegExp("**/secrets/**");
    expect(ssh.test("/home/u/.ssh")).toBe(true);
    expect(ssh.test("/home/u/.ssh/keys/a")).toBe(true);
    expect(ssh.test("/home/u/.sshx/a")).toBe(false);
    expect(secrets.test("/srv/app/secrets/prod")).toBe(true);
    expect(secrets.test("/srv/app/not-secrets/prod")).toBe(false);
  });
});

describe("SessionScope", () => {
  let fake: FakeSessionsDir;
  beforeEach(async () => {
    fake = await FakeSessionsDir.create();
  });
  afterEach(async () => {
    await fake.cleanup();
  });

  it("Given no roots when reading then any cwd is allowed except denied patterns", async () => {
    const scope = new SessionScope({ roots: [], denyPatterns: ["**/secrets/**"] });
    expect(await scope.allowsRead("/a/b")).toBe(true);
    expect(await scope.allowsRead("/a/secrets/b")).toBe(false);
    expect(await scope.allowsRead(null)).toBe(true);
  });

  it("Given roots when reading then only cwds inside them are allowed and an unknown cwd is refused", async () => {
    const root = await fake.makeProject("proj");
    const scope = new SessionScope({ roots: [root], denyPatterns: [] });
    expect(await scope.allowsRead(path.join(root, "sub"))).toBe(true);
    expect(await scope.allowsRead(`${root}-evil`)).toBe(false);
    expect(await scope.allowsRead(null)).toBe(false);
  });

  it("Given a projectDir that is a symlink outside the roots when resolving a write dir then it is refused", async () => {
    const root = await fake.makeProject("allowed");
    const outside = await fake.makeProject("outside");
    const link = path.join(root, "link");
    await symlink(outside, link);
    const scope = new SessionScope({ roots: [root], denyPatterns: [] });
    await expect(scope.resolveWriteDir(link, { requireRoots: true })).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    await expect(scope.resolveWriteDir(link, { requireRoots: true })).rejects.toBeInstanceOf(SessionsError);
  });

  it("Given a real directory inside the roots when resolving then the realpath is returned", async () => {
    const root = await fake.makeProject("allowed");
    const child = path.join(root, "child");
    await mkdir(child);
    const scope = new SessionScope({ roots: [root], denyPatterns: [] });
    await expect(scope.resolveWriteDir(child, { requireRoots: true })).resolves.toContain("child");
  });

  it("Given no roots when creating then it fails closed, but sending to a known dir is allowed", async () => {
    const dir = await fake.makeProject("p");
    const scope = new SessionScope({ roots: [], denyPatterns: [] });
    await expect(scope.resolveWriteDir(dir, { requireRoots: true })).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    await expect(scope.resolveWriteDir(dir, { requireRoots: false })).resolves.toBeTypeOf("string");
  });

  it("Given a home folder, when a send targets the home, an ancestor of it or a project below it with no roots, then only the project is accepted", async () => {
    const home = await fake.makeProject("home");
    const project = path.join(home, "project");
    await mkdir(project);
    const scope = new SessionScope({ roots: [], denyPatterns: [], home });
    await expect(scope.resolveWriteDir(home, { requireRoots: false })).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    await expect(scope.resolveWriteDir(path.dirname(home), { requireRoots: false })).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    await expect(scope.resolveWriteDir(project, { requireRoots: false })).resolves.toContain("project");
  });

  it("Given a relative or missing directory when resolving then it is refused", async () => {
    const scope = new SessionScope({ roots: [], denyPatterns: [] });
    await expect(scope.resolveWriteDir("relative/dir", { requireRoots: false })).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    await expect(
      scope.resolveWriteDir("/definitely/missing/dir", { requireRoots: false }),
    ).rejects.toMatchObject({ reason: "WRITE_SCOPE_DENIED" });
  });
});
