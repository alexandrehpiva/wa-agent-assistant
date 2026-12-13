import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import {
  MONGO_START_TIMEOUT_MS,
  mkTempDir,
  openTestDatabase,
  type TestDatabase,
} from "../helpers/server-mongo.js";
import { PUBLIC_DIR, pngSize, readManifest } from "../pwa/app-files.js";

let database: TestDatabase;
let server: TestServer;
let webRoot: string;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  webRoot = mkTempDir("wa-panel-pwa");
  cpSync(PUBLIC_DIR, webRoot, { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<html></html>");
  server = await buildTestServer(database, { webRoot });
});

afterEach(async () => {
  await server.app.close();
  rmSync(webRoot, { recursive: true, force: true });
});

describe("serving the installable app", () => {
  it("Given no sign-in, When the manifest is requested, Then it is served as a web manifest that is revalidated", async () => {
    const response = await server.anonymous({ method: "GET", url: "/manifest.webmanifest" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/^application\/manifest\+json|^application\/json/);
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(JSON.parse(response.body)).toEqual(readManifest());
  });

  it("Given no sign-in, When the service worker is requested, Then it is JavaScript for the whole origin and revalidated", async () => {
    const response = await server.anonymous({ method: "GET", url: "/sw.js" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/^(text|application)\/javascript/);
    expect(response.headers["service-worker-allowed"]).toBe("/");
    expect(response.headers["cache-control"]).toBe("no-cache");
  });

  it("Given no sign-in, When each icon of the manifest is requested, Then it comes as a PNG with the declared size", async () => {
    for (const icon of readManifest().icons) {
      const response = await server.anonymous({ method: "GET", url: icon.src });
      expect(response.statusCode, icon.src).toBe(200);
      expect(response.headers["content-type"]).toBe("image/png");
      const [width, height] = icon.sizes.split("x").map(Number);
      expect(pngSize(response.rawPayload), icon.src).toEqual({ width, height });
    }
  });

  it("Given no sign-in, When the API is requested, Then it still asks for a credential and is never cached", async () => {
    const response = await server.anonymous({ method: "GET", url: "/api/subjects" });
    expect(response.statusCode).toBe(401);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("Given the files of the app, When the API is requested, Then the service worker file has no say over it", async () => {
    // The script has no fetch logic at all (see installable.test.ts), so /api/ and the stream go straight to the server.
    const stream = await server.anonymous({ method: "GET", url: "/api/stream" });
    expect(stream.statusCode).toBe(401);
  });

  it("Given a file outside the app files, When it is requested, Then it carries no service worker headers", async () => {
    const response = await server.anonymous({ method: "GET", url: "/icon-192.png" });
    expect(response.headers["service-worker-allowed"]).toBeUndefined();
  });
});
