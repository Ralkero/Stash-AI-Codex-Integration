import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  PerformanceMonitor,
  fingerprint,
  operationLabel,
} from "../service/performance.mjs";
import { Stash, pluginInventory } from "../service/stash.mjs";
import { ExactCharacterAdapter } from "../service/exact-character-adapter.mjs";
import { TagCleanupAdapter } from "../service/tag-cleanup-adapter.mjs";
import { PluginAdapters } from "../service/plugin-adapters.mjs";
import { DescriptorTransactions } from "../service/descriptor-transactions.mjs";
import { projectDatabase, databaseDigest } from "../service/global-tag-db.mjs";

const SECRET = "PRIVATE-fixture-title-9f3";
// A Stash client over a scripted fetch. `handler(query, variables)` returns
// data, or throws; `calls` records every document sent.
function client(
  handler,
  { monitor = new PerformanceMonitor(), text = true } = {},
) {
  const calls = [];
  const stash = new Stash({
    apiKey: "fixture-api-key-SECRETKEY",
    monitor,
    fetchImpl: async (_url, init) => {
      const { query, variables } = JSON.parse(init.body);
      calls.push({ query, variables });
      const result = await handler(query, variables, calls.length);
      if (result?.status)
        return { ok: false, status: result.status, json: async () => ({}) };
      const body = JSON.stringify(result?.raw ?? { data: result });
      return text
        ? {
            ok: true,
            text: async () => body,
            json: async () => JSON.parse(body),
          }
        : { ok: true, json: async () => JSON.parse(body) };
    },
  });
  return { stash, calls, monitor };
}
const scene = (id, extra = {}) => ({
  id: String(id),
  title: SECRET,
  tags: [],
  ...extra,
});

test("monitor: counts, sizes, average, maximum and p95 per fingerprint", () => {
  let clock = 0;
  const monitor = new PerformanceMonitor({ now: () => clock });
  const run = (document, ms, outcome, requestBytes = 100) => {
    const done = monitor.begin(document, requestBytes);
    assert.equal(monitor.summary().graphql.inFlight, 1);
    clock += ms;
    done(outcome);
    done(outcome); // settling twice must not double count
  };
  for (let ms = 1; ms <= 100; ms++)
    run("query($id:ID!){findScene(id:$id){id}}", ms, {
      ok: true,
      responseBytes: 10,
    });
  run("query($id:ID!){findScene(id:$id){id}}", 500, {
    ok: false,
    timeout: true,
  });
  run("mutation($i:X!){sceneUpdate(input:$i){id}}", 7, { ok: true });
  const s = monitor.summary();
  assert.equal(s.graphql.total, 102);
  assert.equal(s.graphql.inFlight, 0);
  assert.equal(s.graphql.failed, 1);
  assert.equal(s.graphql.timeouts, 1);
  assert.equal(s.graphql.distinct, 2);
  const read = s.graphql.queries.find((q) => q.operation === "query findScene");
  assert.equal(
    read.fingerprint,
    fingerprint("query($id:ID!){findScene(id:$id){id}}"),
  );
  assert.equal(read.count, 101);
  assert.equal(read.ok, 100);
  assert.equal(read.failed, 1);
  assert.equal(read.maxMs, 500);
  assert.equal(read.totalMs, 5050 + 500);
  assert.equal(read.averageMs, Math.round((5550 / 101) * 100) / 100);
  assert.equal(read.p95Ms, 96, "95th percentile of 1..100 and 500");
  assert.equal(read.requestBytes, 10100);
  assert.equal(read.responseBytes, 1000);
  assert.equal(read.responsesMeasured, 100);
  assert.equal(read.averageResponseBytes, 10);
  const write = s.graphql.queries.find(
    (q) => q.operation === "mutation sceneUpdate",
  );
  assert.equal(
    write.responseBytes,
    null,
    "unknown size is reported as unavailable",
  );
  assert.equal(write.averageResponseBytes, null);
  assert.equal(s.graphql.slowest[0].operation, "query findScene");
});

test("monitor: sample window and fingerprint count are bounded", () => {
  let clock = 0;
  const monitor = new PerformanceMonitor({
    now: () => clock,
    limits: { samples: 8, fingerprints: 3, projections: 2, tables: 2 },
  });
  for (let i = 0; i < 1000; i++) {
    const done = monitor.begin("{a}", 1);
    clock += i < 992 ? 1000 : 1; // only the last 8 are fast
    done({ ok: true });
  }
  const only = monitor.summary().graphql.queries[0];
  assert.equal(only.count, 1000);
  assert.equal(only.sampleCount, 8);
  assert.equal(only.p95Ms, 1, "p95 reflects the recent window, not all time");
  assert.equal(only.maxMs, 1000, "the maximum is all-time");
  for (let i = 0; i < 50; i++) monitor.begin(`{field${i}}`, 1)({ ok: true });
  const s = monitor.summary();
  assert.equal(monitor.queries.size, 3);
  assert.equal(
    s.graphql.distinct,
    4,
    "three tracked plus one shared overflow bucket",
  );
  assert.equal(
    s.graphql.queries.find((q) => q.fingerprint === "other").count,
    48,
  );
  assert.equal(s.graphql.total, 1050);
  for (let i = 0; i < 5; i++)
    monitor.projection({
      outcome: "ok",
      durationMs: i,
      totalRows: 3,
      tables: [1, 2, 3].map((n) => ({ table: "t" + n, rows: 1, readMs: 1 })),
    });
  assert.equal(s.sqlite.projections.length, 0);
  assert.equal(monitor.summary().sqlite.projections.length, 2);
  assert.equal(monitor.summary().sqlite.projections[0].tables.length, 2);
});

test("operation labels are structural identifiers only", () => {
  assert.equal(
    operationLabel("{plugins{id version enabled}}"),
    "query plugins",
  );
  assert.equal(
    operationLabel("query($id:ID!){findScene(id:$id){id}}"),
    "query findScene",
  );
  assert.equal(
    operationLabel(
      "query($a:ID!){s0:findScene(id:$a){id} s1:findScene(id:$a){id}}",
    ),
    "query findScene",
  );
  assert.equal(
    operationLabel(
      "mutation DescriptorOwner($args:Map){runPluginOperation(args:$args)}",
    ),
    "mutation DescriptorOwner",
  );
  assert.equal(operationLabel(""), "query unknown");
  assert.equal(operationLabel(undefined), "query unknown");
});

test("Stash.query is measured without retaining queries, variables, data, errors or keys", async () => {
  const { stash, monitor } = client(async (query, variables) => {
    if (variables.id === "404")
      return { raw: { errors: [{ message: "boom " + SECRET }] } };
    if (variables.id === "500") return { status: 500 };
    if (variables.id === "slow") {
      const error = new Error("timed out " + SECRET);
      error.name = "TimeoutError";
      throw error;
    }
    return { findScene: scene(variables.id) };
  });
  const document = "query($id:ID!){findScene(id:$id){id title}}";
  const ok = await stash.query(document, { id: "1" });
  assert.equal(
    ok.findScene.title,
    SECRET,
    "the caller still receives its data",
  );
  await assert.rejects(
    stash.query(document, { id: "404" }),
    /STASH_QUERY_FAILED/,
  );
  await assert.rejects(
    stash.query(document, { id: "500" }),
    /STASH_UNAVAILABLE/,
  );
  await assert.rejects(stash.query(document, { id: "slow" }), /timed out/);
  const s = monitor.summary();
  const row = s.graphql.queries[0];
  assert.equal(row.count, 4);
  assert.equal(row.ok, 1);
  assert.equal(row.failed, 3);
  assert.equal(row.timeouts, 1);
  assert.equal(s.graphql.inFlight, 0);
  assert.equal(
    row.requestBytes,
    4 *
      Buffer.byteLength(
        JSON.stringify({ query: document, variables: { id: "1" } }),
      ) +
      2 +
      2 +
      3,
  );
  assert.equal(
    row.responsesMeasured,
    2,
    "the success and the GraphQL error body",
  );
  assert.ok(row.responseBytes > 0);
  const everything =
    JSON.stringify(s) + JSON.stringify([...monitor.queries.values()]);
  for (const forbidden of [
    SECRET,
    "SECRETKEY",
    "findScene(id",
    "$id",
    "boom",
    "timed out",
    '"404"',
  ])
    assert.ok(!everything.includes(forbidden), forbidden);
  assert.deepEqual(Object.keys(row).sort(), [
    "averageMs",
    "averageRequestBytes",
    "averageResponseBytes",
    "count",
    "failed",
    "fingerprint",
    "maxMs",
    "ok",
    "operation",
    "p95Ms",
    "requestBytes",
    "responseBytes",
    "responsesMeasured",
    "sampleCount",
    "timeouts",
    "totalMs",
  ]);
});

test("response size is unavailable, not estimated, when the body cannot be measured", async () => {
  const { stash, monitor } = client(async () => ({ ok: true }), {
    text: false,
  });
  await stash.query("{version{version}}");
  const row = monitor.summary().graphql.queries[0];
  assert.equal(row.responseBytes, null);
  assert.equal(row.responsesMeasured, 0);
  assert.equal(monitor.summary().graphql.responseBytes, null);
  // And a client without a monitor behaves exactly as before.
  const plain = new Stash({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ data: { a: 1 } }),
    }),
  });
  assert.deepEqual(await plain.query("{a}"), { a: 1 });
});

// ---- B1: batched scene reads ----------------------------------------------

function sceneServer({ missing = [], poison = [], wrong = [] } = {}) {
  return client(async (query, variables) => {
    const ids = Object.values(variables);
    if (ids.some((v) => poison.includes(v)))
      return { raw: { errors: [{ message: "x" }] } };
    if ("id" in variables)
      return {
        findScene: missing.includes(variables.id) ? null : scene(variables.id),
      };
    const data = {};
    for (const m of query.matchAll(/(\w+):findScene\(id:\$(\w+)\)/g)) {
      const v = variables[m[2]];
      data[m[1]] = missing.includes(v)
        ? null
        : scene(wrong.includes(v) ? "999999" : v);
    }
    return data;
  });
}
const idsTo = (n) => Array.from({ length: n }, (_, i) => String(i + 1));

test("500 scenes are read in 25 aliased requests, each result tied to its own ID", async () => {
  const { stash, calls } = sceneServer();
  const adapter = new ExactCharacterAdapter(stash);
  const read = await adapter.scenes(idsTo(500).reverse());
  assert.equal(calls.length, 25);
  assert.equal(read.size, 500);
  for (const id of idsTo(500)) assert.equal(read.get(id).scene.id, id);
  for (const call of calls) {
    assert.equal(Object.keys(call.variables).length, 20);
    assert.doesNotMatch(call.query, /mutation/);
    assert.ok(call.query.length < 20000, "bounded document size");
    // Values travel as variables, never inside the document.
    assert.doesNotMatch(call.query, /findScene\(id:\s*["\d]/);
  }
  // The batched selection is exactly the single-scene selection.
  await adapter.scene("1");
  const fields = (q) => /findScene\(id:\$\w+\)\{(.*?)\}(?: s1:|\}$)/.exec(q)[1];
  assert.equal(fields(calls[0].query), fields(calls.at(-1).query));
});

test("batch reads keep per-scene outcomes: missing, invalid and duplicate IDs", async () => {
  const { stash, calls } = sceneServer({ missing: ["3", "41"] });
  const adapter = new ExactCharacterAdapter(stash);
  const read = await adapter.scenes([...idsTo(45), "7", "7"]);
  assert.equal(read.size, 45, "duplicates are read once");
  assert.equal(calls.length, 3);
  assert.equal(read.get("3").error.message, "SCENE_NOT_FOUND");
  assert.equal(read.get("41").error.message, "SCENE_NOT_FOUND");
  assert.equal(read.get("4").scene.id, "4");
  await assert.rejects(adapter.scenes(["1", "abc"]), /INVALID_INPUT/);
  await assert.rejects(
    adapter.scenes(["1"], { batchSize: 500 }),
    /INVALID_INPUT/,
  );
  assert.equal((await adapter.scenes([])).size, 0);
});

test("a failed batch falls back to individual reads for that batch only", async () => {
  const { stash, calls } = sceneServer({ poison: ["25"], missing: ["30"] });
  const adapter = new ExactCharacterAdapter(stash);
  const read = await adapter.scenes(idsTo(60), { concurrency: 1 });
  // 3 batches; the second fails and is replaced by 20 single reads.
  assert.equal(calls.length, 3 + 20);
  const singles = calls
    .filter((c) => "id" in c.variables)
    .map((c) => c.variables.id);
  assert.deepEqual(singles, idsTo(40).slice(20), "only the affected batch");
  assert.equal(read.size, 60);
  assert.equal(read.get("25").error.message, "STASH_QUERY_FAILED");
  assert.equal(read.get("30").error.message, "SCENE_NOT_FOUND");
  for (const id of ["21", "24", "26", "40"])
    assert.equal(
      read.get(id).scene.id,
      id,
      "valid neighbours are not excluded",
    );
  // A row that is not the scene its alias asked for is never trusted.
  const odd = sceneServer({ wrong: ["5"] });
  const mixed = await new ExactCharacterAdapter(odd.stash).scenes(idsTo(10));
  assert.equal(mixed.get("5").scene.id, "5");
  assert.equal(odd.calls.length, 2);
});

// ---- B2: audit page ---------------------------------------------------------

test("an audit page asks for one scene count, and remaining at cursor 0 is the total", async () => {
  const library = idsTo(230);
  const { stash, calls } = client(async (_query, { after }) => {
    const rest = library.filter((id) => Number(id) > after);
    return {
      findScenes: {
        count: rest.length,
        scenes: rest.slice(0, 100).map((id) => ({
          id,
          updated_at: "2026-01-01T00:00:00Z",
          tags: [],
          studio: null,
          groups: [],
        })),
      },
    };
  });
  const adapter = new TagCleanupAdapter(stash);
  const first = await adapter.page(0);
  assert.equal(first.remaining, 230);
  assert.equal(first.rows.length, 100);
  assert.ok(!("total" in first));
  assert.equal((await adapter.page(100)).remaining, 130);
  assert.equal((await adapter.page(230)).remaining, 0);
  for (const call of calls) {
    assert.equal(
      call.query.split("findScenes(").length - 1,
      1,
      "one count resolver per page",
    );
    assert.doesNotMatch(call.query, /total:/);
  }
});

// ---- B3: mutation ------------------------------------------------------------

test("the approved mutation returns only the scene ID", async () => {
  const { stash, calls, monitor } = client(async (query, variables) => ({
    sceneUpdate: query.includes("tags")
      ? scene(variables.input.id, { details: "x".repeat(500) })
      : { id: variables.input.id },
  }));
  assert.deepEqual(
    await stash.updateApproved({ id: "12", title: "t", tag_ids: ["1"] }),
    { id: "12" },
  );
  assert.equal(
    calls[0].query,
    "mutation($input:SceneUpdateInput!){sceneUpdate(input:$input){id}}",
  );
  assert.deepEqual(calls[0].variables, {
    input: { id: "12", title: "t", tag_ids: ["1"] },
  });
  assert.ok(monitor.summary().graphql.queries[0].responseBytes < 60);
  await assert.rejects(
    stash.updateApproved({ id: "12", unexpected: 1 }),
    /INVALID_INPUT/,
  );
  assert.equal(calls.length, 1, "validation still runs before any request");
});

// ---- B4: plugin inventory single-flight --------------------------------------

test("overlapping inventory reads share one request; later reads are always live", async () => {
  let version = "0.9.28",
    release;
  const { stash, calls } = client(async () => {
    await new Promise((resolve) => (release = resolve));
    return { plugins: [{ id: "scene-auto-tagger", version, enabled: true }] };
  });
  const a = pluginInventory(stash),
    b = pluginInventory(stash, { timeoutMs: 8000 }),
    c = stash.pluginInventory();
  while (!release) await new Promise((r) => setTimeout(r, 1));
  release();
  const [ra, rb, rc] = await Promise.all([a, b, c]);
  assert.equal(calls.length, 1);
  assert.equal(ra, rb);
  assert.equal(rb, rc);
  assert.equal(stash.inventoryFlight, null, "nothing is kept after it settles");
  // A downgrade between operations is seen by the very next read.
  version = "0.9.19";
  release = null;
  const later = pluginInventory(stash);
  while (!release) await new Promise((r) => setTimeout(r, 1));
  release();
  assert.equal((await later).plugins[0].version, "0.9.19");
  assert.equal(calls.length, 2);
});

test("a failed shared inventory read fails its callers and is not remembered", async () => {
  let fail = true;
  const { stash, calls } = client(async () =>
    fail ? { status: 503 } : { plugins: [] },
  );
  const results = await Promise.allSettled([
    pluginInventory(stash),
    pluginInventory(stash),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "rejected"],
  );
  assert.equal(calls.length, 1);
  assert.equal(stash.inventoryFlight, null);
  fail = false;
  assert.deepEqual(await pluginInventory(stash), { plugins: [] });
  assert.equal(calls.length, 2);
  // Objects that only implement query() keep working, one request each.
  let plain = 0;
  const fake = { query: async () => (plain++, { plugins: [] }) };
  await Promise.all([pluginInventory(fake), pluginInventory(fake)]);
  assert.equal(plain, 2);
});

test("owner gates still hold: a stale or downgraded owner is never invoked", async () => {
  let version = "0.9.28",
    operations = 0;
  const { stash, calls } = client(async (query, variables) => {
    if (query.includes("runPluginOperation")) {
      operations++;
      return {
        runPluginOperation: {
          apiVersion: 1,
          owner: variables.plugin_id ?? "scene-auto-tagger",
          ownerVersion: version,
          readOnly: true,
          observedAt: "2026-01-01T00:00:00.000Z",
          authority: "explicit-character-rules-v1",
          taxonomyComplete: false,
          maxScenes: 20,
          maxTagsPerScene: 100,
          scenes: [],
        },
      };
    }
    return { plugins: [{ id: "scene-auto-tagger", version, enabled: true }] };
  });
  const adapters = new PluginAdapters(stash);
  await adapters.capabilities(); // discovery: characters and descriptors available
  const inventory = () =>
    calls.filter((c) => c.query === "{plugins{id version enabled}}").length;
  const before = inventory();
  await Promise.all([
    adapters.read("characters", { sceneIds: ["1"] }).catch(() => {}),
    adapters.read("descriptors", { sceneIds: ["1"] }).catch(() => {}),
  ]);
  assert.equal(
    inventory() - before,
    1,
    "two concurrent owner reads, one inventory request",
  );
  // Downgrade: the cached discovery says available, the live check says no.
  version = "0.9.19";
  const invoked = operations;
  const denied = await adapters.read("characters", { sceneIds: ["1"] });
  assert.equal(denied.status, "unavailable");
  assert.equal(operations, invoked, "the downgraded owner was not called");
  assert.equal(inventory() - before, 2, "a later read fetched fresh inventory");
  const descriptors = new DescriptorTransactions(stash);
  await assert.rejects(
    descriptors.call({ kind: "capabilities" }),
    /DESCRIPTOR_OWNER_UNAVAILABLE/,
  );
  assert.equal(operations, invoked);
});

// ---- B5: startup check --------------------------------------------------------

test("startup check: one request for reachable+compatible, incompatible and unavailable", async () => {
  const fields = (names) => ({
    version: { version: "v", hash: "h" },
    __type: { inputFields: names.map((name) => ({ name })) },
  });
  const all = [
    "id",
    "title",
    "details",
    "rating100",
    "tag_ids",
    "studio_id",
    "groups",
  ];
  let c = client(async () => fields(all));
  assert.deepEqual(await c.stash.startupCheck(), {
    reachable: true,
    version: "v",
    fork: "h",
    compatible: true,
  });
  assert.equal(c.calls.length, 1);
  assert.doesNotMatch(
    c.calls[0].query,
    /findScenes/,
    "no scene count at startup",
  );
  c = client(async () => fields(all.filter((n) => n !== "groups")));
  assert.equal((await c.stash.startupCheck()).compatible, false);
  c = client(async () => ({
    version: { version: "v", hash: "h" },
    __type: null,
  }));
  assert.deepEqual(await c.stash.startupCheck(), {
    reachable: true,
    version: "v",
    fork: "h",
    compatible: false,
  });
  c = client(async () => ({ status: 502 }));
  await assert.rejects(c.stash.startupCheck(), /STASH_UNAVAILABLE/);
  // The explicit status tool is unchanged and still reports the scene count.
  c = client(async () => ({
    version: { version: "v", hash: "h" },
    findScenes: { count: 42 },
  }));
  assert.deepEqual(await c.stash.status(), {
    reachable: true,
    version: "v",
    fork: "h",
    sceneCount: 42,
    toolSchema: 3,
  });
  c = client(async () => fields(all));
  assert.equal(await c.stash.compatible(), true);
});

// ---- Phase C: SQLite projection ------------------------------------------------

async function database(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-perf-db-"));
  const file = path.join(dir, "private-name-" + SECRET + ".sqlite");
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE blobs(checksum TEXT PRIMARY KEY,blob BLOB);
 CREATE TABLE tags(id INTEGER PRIMARY KEY,name TEXT,image_blob TEXT REFERENCES blobs(checksum));
 CREATE TABLE scenes(id INTEGER PRIMARY KEY,title TEXT,phash INTEGER);
 CREATE TABLE images(id INTEGER PRIMARY KEY,title TEXT);
 CREATE TABLE scenes_tags(scene_id INTEGER REFERENCES scenes(id),tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE);
 CREATE TABLE images_tags(image_id INTEGER REFERENCES images(id),tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE);
 CREATE TABLE tag_aliases(tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE,alias TEXT);
 CREATE TABLE saved_filters(id INTEGER PRIMARY KEY,filter TEXT);
 INSERT INTO blobs VALUES ('a',NULL),('shared',NULL);
 INSERT INTO tags VALUES(7,'${SECRET}','a'),(8,'Character','shared'),(9,'Other','shared');
 INSERT INTO scenes VALUES(1,'${SECRET}',9007199254740993),(2,'two',-5);
 INSERT INTO images VALUES(1,'img');
 INSERT INTO scenes_tags VALUES(1,7),(1,8),(2,8);INSERT INTO images_tags VALUES(1,7),(1,8);
 INSERT INTO tag_aliases VALUES(7,'alias');`);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { db, file };
}

test("projection measurements are names and numbers only, and change no result", async (t) => {
  const { db, file } = await database(t);
  const plain = projectDatabase(file, ["7"]);
  let record;
  const measured = projectDatabase(file, ["7"], {
    measure: (r) => (record = r),
  });
  assert.deepEqual(
    measured,
    plain,
    "instrumentation does not alter the projection",
  );
  assert.equal(record.outcome, "ok");
  assert.equal(record.totalRows, 2 + 3 + 2 + 1 + 3 + 2 + 1 + 0);
  assert.deepEqual(record.tables.map((t) => [t.table, t.rows]).sort(), [
    ["blobs", 2],
    ["images", 1],
    ["images_tags", 2],
    ["saved_filters", 0],
    ["scenes", 2],
    ["scenes_tags", 3],
    ["tag_aliases", 1],
    ["tags", 3],
  ]);
  for (const t of record.tables) assert.ok(t.readMs >= 0);
  assert.ok(
    record.durationMs > 0 && record.heapBefore > 0 && record.rssAfter > 0,
  );
  const monitor = new PerformanceMonitor();
  monitor.projection(record);
  const text = JSON.stringify(monitor.summary());
  assert.ok(!text.includes(SECRET), "no row content and no file path");
  assert.ok(!text.includes(path.dirname(file)));

  // Integrity is unchanged: untouched tables reuse their hash, touched tables
  // are recomputed, and the after-digest still equals a real deletion.
  assert.equal(
    record.hashesReused,
    3,
    "scenes, images and saved_filters lose no rows",
  );
  for (const table of ["scenes", "images", "saved_filters"])
    assert.equal(plain.afterHashes[table], plain.beforeHashes[table]);
  for (const table of [
    "tags",
    "scenes_tags",
    "images_tags",
    "tag_aliases",
    "blobs",
  ])
    assert.notEqual(plain.afterHashes[table], plain.beforeHashes[table], table);
  assert.equal(plain.beforeDigest, databaseDigest(file));
  db.exec(
    "BEGIN;UPDATE tags SET image_blob=NULL WHERE id=7;DELETE FROM blobs WHERE checksum='a';DELETE FROM tags WHERE id=7;COMMIT;",
  );
  assert.equal(databaseDigest(file), plain.afterDigest);

  // A failed projection is recorded as failed and still throws.
  let failed;
  assert.throws(
    () => projectDatabase(file, ["7"], { measure: (r) => (failed = r) }),
    /GLOBAL_TAG_MISSING/,
  );
  assert.equal(failed.outcome, "failed");
});
