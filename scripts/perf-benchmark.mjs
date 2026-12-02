// Deterministic fixture benchmark for the GraphQL and SQLite workload.
// It talks only to an in-process fixture server and a temporary SQLite file.
// It never contacts Stash, Anthropic, or any production state.
//   node scripts/perf-benchmark.mjs          human-readable table
//   node scripts/perf-benchmark.mjs --json   machine-readable
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { Stash } from "../service/stash.mjs";
import { ExactCharacterAdapter } from "../service/exact-character-adapter.mjs";
import { TagCleanupAdapter } from "../service/tag-cleanup-adapter.mjs";
import { PluginAdapters } from "../service/plugin-adapters.mjs";
import { hydrateScenes } from "../service/scene-cards.mjs";
import { projectDatabase } from "../service/global-tag-db.mjs";

const SCENES = 2500;
const scene = (n) => ({
  id: String(n),
  title: "Fixture scene " + n,
  details: "A fixture description of ordinary length for scene " + n + ".",
  rating100: 60,
  updated_at: "2026-01-01T00:00:00Z",
  created_at: "2025-01-01T00:00:00Z",
  date: "2025-01-01",
  code: null,
  director: null,
  urls: [],
  organized: false,
  custom_fields: {},
  tags: [1, 2, 3, 4].map((t) => ({ id: String(t), name: "Character " + t })),
  studio: { id: "5", name: "Franchise" },
  performers: [],
  groups: [{ group: { id: "9", name: "Author" }, scene_index: null }],
  galleries: [],
  stash_ids: [],
  files: [{ basename: "fixture-" + n + ".mp4", width: 1920, height: 1080 }],
});
const stats = { requests: 0, bytes: 0, resolvers: {}, labels: {} };
const reset = () =>
  Object.assign(stats, { requests: 0, bytes: 0, resolvers: {}, labels: {} });
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { query, variables } = JSON.parse(body);
  stats.requests++;
  for (const name of [
    "findScenes",
    "findScene",
    "plugins",
    "__type",
    "version",
  ]) {
    const hits =
      query.split(name + "(").length - 1 + (query.split(name + "{").length - 1);
    if (hits) stats.resolvers[name] = (stats.resolvers[name] || 0) + hits;
  }
  let data = {};
  if (query.includes("runPluginOperation"))
    data = {
      runPluginOperation: {
        apiVersion: 1,
        owner: variables.plugin_id,
        ownerVersion: "0.9.28",
        readOnly: true,
        observedAt: "2026-01-01T00:00:00.000Z",
        authority: "explicit-character-rules-v1",
        taxonomyComplete: false,
        maxScenes: 20,
        maxTagsPerScene: 100,
        scenes: [],
      },
    };
  else if (query.startsWith("mutation"))
    data = {
      sceneUpdate: query.includes("tags")
        ? scene(Number(variables.input.id))
        : { id: variables.input.id },
    };
  else if (/findScene\(id:\$/.test(query)) {
    // Singular lookups, plain or aliased.
    for (const m of query.matchAll(/(?:(\w+):)?findScene\(id:\$(\w+)\)/g))
      data[m[1] || "findScene"] = scene(Number(variables[m[2]]));
  } else if (query.includes("findScenes(")) {
    const after = variables.after ?? 0;
    const perPage = query.includes("per_page:1}") ? 1 : 100;
    data.findScenes = {
      count: Math.max(0, SCENES - after),
      scenes: Array.from(
        { length: Math.min(perPage, Math.max(0, SCENES - after)) },
        (_, i) => {
          const s = scene(after + i + 1);
          return {
            id: s.id,
            updated_at: s.updated_at,
            tags: s.tags.map((t) => ({ id: t.id })),
            studio: { id: "5" },
            groups: [{ group: { id: "9" } }],
          };
        },
      ),
    };
    if (query.includes("total:findScenes")) data.total = { count: SCENES };
  }
  if (query.includes("plugins{"))
    data.plugins = [
      { id: "scene-auto-tagger", version: "0.9.28", enabled: true },
    ];
  if (query.includes("version{"))
    data.version = { version: "fixture", hash: "fixture" };
  if (query.includes("__type"))
    data.__type = {
      inputFields: [
        "id",
        "title",
        "details",
        "rating100",
        "tag_ids",
        "studio_id",
        "groups",
      ].map((name) => ({ name })),
    };
  const text = JSON.stringify({ data });
  stats.bytes += Buffer.byteLength(text);
  res.setHeader("Content-Type", "application/json");
  res.end(text);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const stash = new Stash({
  url: `http://127.0.0.1:${server.address().port}/graphql`,
});
async function measure(run) {
  reset();
  const started = performance.now();
  await run();
  return {
    requests: stats.requests,
    responseBytes: stats.bytes,
    ms: Math.round((performance.now() - started) * 10) / 10,
    resolvers: { ...stats.resolvers },
  };
}
const results = {};

// 1. 500-scene Exact Character Cleanup preparation reads.
{
  const adapter = new ExactCharacterAdapter(stash);
  const ids = Array.from({ length: 500 }, (_, i) => String(i + 1));
  results.cleanupPreparation = await measure(async () => {
    if (adapter.scenes) {
      const read = await adapter.scenes(ids);
      if (read.size !== 500) throw Error("incomplete");
    } else for (const id of ids) await adapter.scene(id);
  });
  results.cleanupPreparation.mode = adapter.scenes ? "batched" : "sequential";
}
// 2. Full-library audit paging (one pass over the fixture library).
{
  const adapter = new TagCleanupAdapter(stash);
  results.auditPass = await measure(async () => {
    for (let cursor = 0; ;) {
      const page = await adapter.page(cursor);
      if (!page.rows.length) break;
      cursor = Number(page.rows.at(-1).id);
    }
  });
  results.auditPass.countResolvers = results.auditPass.resolvers.findScenes;
}
// 3. Approved metadata mutation response.
results.mutation = await measure(() =>
  stash.updateApproved({ id: "1", title: "fixture" }),
);
// 4. Scene-card hydration: concurrent owner reads.
{
  const adapters = new PluginAdapters(stash);
  results.ownerInventory = await measure(() =>
    hydrateScenes(stash, adapters, {
      sourceTool: "find_scenes",
      scenes: [{ sceneId: "1", findings: [] }],
    }).catch(() => {}),
  );
  results.ownerInventory.inventoryQueries =
    results.ownerInventory.resolvers.plugins || 0;
}
// 5. Startup reachability and compatibility.
results.startup = await measure(async () => {
  if (stash.startupCheck) await stash.startupCheck();
  else {
    await stash.status();
    await stash.compatible();
  }
});
server.close();

// 6. SQLite projection on a synthetic library-sized database.
{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-bench-"));
  const file = path.join(dir, "bench.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE blobs(checksum TEXT PRIMARY KEY, blob BLOB);
    CREATE TABLE tags(id INTEGER PRIMARY KEY, name TEXT, image_blob TEXT REFERENCES blobs(checksum));
    CREATE TABLE scenes(id INTEGER PRIMARY KEY, title TEXT, details TEXT, phash INTEGER);
    CREATE TABLE images(id INTEGER PRIMARY KEY, title TEXT);
    CREATE TABLE scenes_tags(scene_id INTEGER REFERENCES scenes(id) ON DELETE CASCADE, tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE);
    CREATE TABLE images_tags(image_id INTEGER REFERENCES images(id) ON DELETE CASCADE, tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE);
    CREATE TABLE tag_aliases(tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE, alias TEXT);
    CREATE TABLE tag_stash_ids(tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE, endpoint TEXT, stash_id TEXT);
    CREATE TABLE tag_custom_fields(tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE, field TEXT, value TEXT);
    CREATE TABLE saved_filters(id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE files(id INTEGER PRIMARY KEY, basename TEXT, size INTEGER, fingerprint INTEGER);`);
  db.exec("BEGIN");
  const run = (sql) => db.prepare(sql);
  const tag = run("INSERT INTO tags VALUES(?,?,NULL)");
  for (let i = 1; i <= 800; i++) tag.run(i, "Tag " + i);
  const sc = run("INSERT INTO scenes VALUES(?,?,?,?)");
  const st = run("INSERT INTO scenes_tags VALUES(?,?)");
  const fl = run("INSERT INTO files VALUES(?,?,?,?)");
  for (let i = 1; i <= 20000; i++) {
    sc.run(
      i,
      "Scene " + i,
      "Fixture details " + i,
      9007199254740993n + BigInt(i),
    );
    fl.run(
      i,
      "file-" + i + ".mp4",
      1000000 + i,
      -9007199254740993n - BigInt(i),
    );
    for (let t = 0; t < 4; t++) st.run(i, ((i * 7 + t * 13) % 800) + 1);
  }
  const im = run("INSERT INTO images VALUES(?,?)");
  const it = run("INSERT INTO images_tags VALUES(?,?)");
  for (let i = 1; i <= 60000; i++) {
    im.run(i, "Image " + i);
    it.run(i, (i % 800) + 1);
  }
  db.exec("COMMIT");
  db.close();
  const runs = [];
  let measured;
  for (let i = 0; i < 5; i++) {
    globalThis.gc?.();
    const heapBefore = process.memoryUsage().heapUsed,
      rssBefore = process.memoryUsage().rss,
      started = performance.now();
    const projection = projectDatabase(file, ["7", "9"], {
      measure: (record) => (measured = record),
    });
    runs.push({
      ms: performance.now() - started,
      heapDelta: process.memoryUsage().heapUsed - heapBefore,
      rssDelta: process.memoryUsage().rss - rssBefore,
      digest: projection.beforeDigest + projection.afterDigest,
    });
  }
  const median = (key) => [...runs].sort((a, b) => a[key] - b[key])[2][key];
  results.sqliteProjection = {
    rows: 20000 * 6 + 60000 * 2 + 800,
    medianMs: Math.round(median("ms")),
    medianHeapDeltaMB: Math.round(median("heapDelta") / 1048576),
    medianRssDeltaMB: Math.round(median("rssDelta") / 1048576),
    digest: runs[0].digest.slice(0, 24),
    stableDigest: runs.every((r) => r.digest === runs[0].digest),
    instrumented: Boolean(measured),
    hashesReused: measured?.hashesReused ?? null,
  };
  await fs.rm(dir, { recursive: true, force: true });
}
if (process.argv.includes("--json"))
  console.log(JSON.stringify(results, null, 2));
else {
  const r = results;
  console.log(
    "Fixture benchmark (in-process fixture server and synthetic SQLite; not production Stash)",
  );
  console.table({
    "500-scene cleanup preparation": {
      requests: r.cleanupPreparation.requests,
      ms: r.cleanupPreparation.ms,
      note: r.cleanupPreparation.mode,
    },
    "Audit pass, 2,500 scenes": {
      requests: r.auditPass.requests,
      ms: r.auditPass.ms,
      note: r.auditPass.countResolvers + " count resolvers",
    },
    "Approved mutation": {
      requests: r.mutation.requests,
      ms: r.mutation.ms,
      note: r.mutation.responseBytes + " response bytes",
    },
    "Scene-card owner reads": {
      requests: r.ownerInventory.requests,
      ms: r.ownerInventory.ms,
      note: r.ownerInventory.inventoryQueries + " inventory queries",
    },
    "Startup check": {
      requests: r.startup.requests,
      ms: r.startup.ms,
      note: "",
    },
    "SQLite projection, 240,800 rows": {
      requests: 0,
      ms: r.sqliteProjection.medianMs,
      note: `heap +${r.sqliteProjection.medianHeapDeltaMB} MB, rss +${r.sqliteProjection.medianRssDeltaMB} MB`,
    },
  });
}
