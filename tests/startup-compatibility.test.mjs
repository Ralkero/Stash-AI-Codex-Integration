import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { createService } from "../service/main.mjs";
import { Stash } from "../service/stash.mjs";

const FIELDS = [
  "id",
  "title",
  "details",
  "rating100",
  "tag_ids",
  "studio_id",
  "groups",
];
const schema = (names = FIELDS) => ({
  inputFields: names.map((name) => ({ name })),
});
const SECRET = "PRIVATE-response-detail-41c";

// A real companion on temporary state, with writes requested in its config and
// a ready provider, against a fixture GraphQL server whose startup answer is
// chosen by the test. Whether writes become enabled is therefore decided only
// by the startup compatibility result.
async function companion(answer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-startup-"));
  const queries = [];
  const gql = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { query } = JSON.parse(body);
    queries.push(query);
    const result = answer(query);
    if (result === "down") {
      res.statusCode = 503;
      res.end("unavailable " + SECRET);
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  await new Promise((r) => gql.listen(0, "127.0.0.1", r));
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({
      schema: 1,
      port: 9998,
      stashUrl: `http://127.0.0.1:${gql.address().port}/graphql`,
      origins: ["http://localhost:9999"],
      writesEnabled: true,
    }),
  );
  class ReadyProvider extends EventEmitter {
    threads = new Set();
    authenticated = true;
    async start() {}
    close() {}
  }
  const app = await createService({
    stateDir: dir,
    runtimeFactory: () => new ReadyProvider(),
  });
  await app.ready;
  return {
    status: app.status(),
    queries,
    async close() {
      await app.close().catch(() => {});
      await new Promise((r) => gql.close(r));
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}
const startup =
  (version, type = schema()) =>
  (query) =>
    query.includes("__type")
      ? {
          data: { ...(version === undefined ? {} : { version }), __type: type },
        }
      : { data: {} };

test("writes are enabled only for a known version and a compatible schema", async () => {
  const c = await companion(startup({ version: "v0.31.1", hash: "build" }));
  try {
    assert.equal(c.status.runtimeState, "ready");
    assert.equal(c.status.stashReachable, true);
    assert.equal(c.status.stashCompatibility, "compatible");
    assert.equal(c.status.writesEnabled, true);
    // Still one startup request, with no scene count.
    const checks = c.queries.filter((q) => q.includes("__type"));
    assert.equal(checks.length, 1);
    assert.match(checks[0], /version\{version hash\}/);
    assert.doesNotMatch(checks[0], /findScenes/);
    assert.equal(c.queries.filter((q) => q.includes("version{")).length, 1);
  } finally {
    await c.close();
  }
});

for (const [name, version] of [
  ["version: null", null],
  ["a missing version property", undefined],
  ["a version object without a version string", { hash: "build" }],
  ["an empty version string", { version: "", hash: "build" }],
  ["a blank version string", { version: "   ", hash: "build" }],
  ["a non-string version", { version: 31, hash: "build" }],
  ["a version that is not an object", "v0.31.1"],
  ["a version array", ["v0.31.1"]],
])
  test(`${name} never enables writes, though the schema is compatible`, async () => {
    const c = await companion(startup(version));
    try {
      assert.equal(c.status.writesEnabled, false);
      assert.equal(c.status.stashCompatibility, "STASH_VERSION_UNAVAILABLE");
      assert.equal(c.status.stashReachable, true, "the server did answer");
      assert.equal(c.status.runtimeState, "ready", "reading still works");
      assert.equal(c.queries.filter((q) => q.includes("__type")).length, 1);
    } finally {
      await c.close();
    }
  });

test("a known version with an incompatible schema never enables writes", async () => {
  for (const type of [
    schema(FIELDS.filter((n) => n !== "groups")),
    schema([]),
    null,
    { inputFields: null },
    { inputFields: "id title details rating100 tag_ids studio_id groups" },
    { inputFields: [null, { name: "id" }] },
  ]) {
    const c = await companion(
      startup({ version: "v0.31.1", hash: "build" }, type),
    );
    try {
      assert.equal(c.status.writesEnabled, false);
      assert.equal(c.status.stashCompatibility, "STASH_SCHEMA_INCOMPATIBLE");
      assert.equal(c.status.stashReachable, true);
    } finally {
      await c.close();
    }
  }
});

test("an unreachable server or a failed query never enables writes and leaks nothing", async () => {
  for (const answer of [
    () => "down",
    () => ({ errors: [{ message: "boom " + SECRET }] }),
    () => ({ data: null }),
  ]) {
    const c = await companion(answer);
    try {
      assert.equal(c.status.writesEnabled, false);
      assert.equal(c.status.stashReachable, false);
      assert.equal(c.status.stashCompatibility, "STASH_UNAVAILABLE");
      assert.equal(c.status.lastError, "STASH_UNAVAILABLE");
      assert.ok(!JSON.stringify(c.status).includes(SECRET));
    } finally {
      await c.close();
    }
  }
});

test("startupCheck reports reachability, a fixed reason and no response content", async () => {
  const check = async (data) => {
    const stash = new Stash({
      fetchImpl: async () => ({ ok: true, json: async () => ({ data }) }),
    });
    return stash.startupCheck();
  };
  assert.deepEqual(
    await check({ version: { version: "v1", hash: "h" }, __type: schema() }),
    {
      reachable: true,
      version: "v1",
      fork: "h",
      compatible: true,
      reason: null,
    },
  );
  // A usable version without a build hash is still a version.
  assert.deepEqual(
    await check({ version: { version: "v1" }, __type: schema() }),
    {
      reachable: true,
      version: "v1",
      fork: null,
      compatible: true,
      reason: null,
    },
  );
  for (const version of [
    null,
    undefined,
    {},
    { version: "" },
    { version: SECRET.length },
    SECRET,
  ]) {
    const result = await check({ version, __type: schema() });
    assert.deepEqual(result, {
      reachable: true,
      version: null,
      fork: null,
      compatible: false,
      reason: "STASH_VERSION_UNAVAILABLE",
    });
  }
  // Both problems at once: the version reason is reported, never "compatible".
  const both = await check({ version: null, __type: null });
  assert.equal(both.compatible, false);
  assert.equal(both.reason, "STASH_VERSION_UNAVAILABLE");
  const malformed = await check({
    version: { version: SECRET, hash: { nested: SECRET } },
    __type: schema(["id"]),
  });
  assert.equal(malformed.compatible, false);
  assert.equal(malformed.reason, "STASH_SCHEMA_INCOMPATIBLE");
  assert.equal(malformed.fork, null, "a malformed hash is not passed through");
});
