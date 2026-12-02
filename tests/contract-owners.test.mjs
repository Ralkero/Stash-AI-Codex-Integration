// Executable owner contract tests. Each test names the registry contract it
// exercises and the exact provider implementation (by registry ID and SHA-256)
// it ran. The owner code is the real generated owner block shipped as a
// repository fixture; its only I/O is a recording GraphQL transport, so every
// operation it sends is observed. No Stash, network or credential is used.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { REGISTRY, contract } from "../service/compatibility.mjs";
import { locate } from "../scripts/lib/compat-providers.mjs";
import { PluginAdapters } from "../service/plugin-adapters.mjs";
import { DescriptorTransactions } from "../service/descriptor-transactions.mjs";

const require = createRequire(import.meta.url);
const implementation = (id) =>
  Object.values(REGISTRY.components)
    .flatMap((c) => c.implementations)
    .find((m) => m.id === id);

// Loads a registered fixture only if its bytes are the audited bytes.
function owner(id) {
  const m = implementation(id);
  const found = locate(REGISTRY, id);
  assert.ok(
    found,
    `${id}: fixture missing or its SHA-256 differs from the registry`,
  );
  const resolved = require.resolve(found.file);
  delete require.cache[resolved];
  return { module: require(resolved), version: m.version, sha256: m.sha256 };
}
// A GraphQL transport that records every document and answers from `data`.
function transport(answer) {
  const calls = [];
  return {
    calls,
    runtime: {
      gql: {
        Do(query, variables) {
          calls.push({ query, variables: structuredClone(variables) });
          return answer(query, variables, calls.length);
        },
      },
    },
    mutations: () => calls.filter((c) => /^\s*mutation/.test(c.query)),
  };
}
const iso = (value) =>
  typeof value === "string" &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString() === value &&
  Math.abs(Date.now() - Date.parse(value)) < 60000;
// A fake Stash client whose plugin operations are served by the real owner.
function stashFor(run, liveVersion, pluginId = "scene-auto-tagger") {
  const queries = [];
  return {
    queries,
    query: async (q, v = {}) => {
      queries.push({ q, v: structuredClone(v) });
      if (q === "{plugins{id version enabled}}")
        return {
          plugins: [{ id: pluginId, version: liveVersion, enabled: true }],
        };
      if (q.includes("runPluginOperation")) {
        assert.equal(v.plugin_id ?? pluginId, pluginId);
        return { runPluginOperation: run(structuredClone(v.args)) };
      }
      throw Error("unexpected companion query");
    },
  };
}

// ---- auto-tagger.descriptor-transactions @ 0.9.20 ----------------------------

const DESCRIPTOR = "auto-tagger.descriptor-transactions";
const scene = (overrides = {}) => ({
  id: "647",
  updated_at: "2026-01-01T00:00:00Z",
  files: [{ path: "C:/Library/Rule34/fixture.mp4" }],
  custom_fields: {
    r34_sex_acts_positions: JSON.stringify(["Missionary"]),
    r34_ending_descriptors: null,
    r34_scene_descriptor_status: "reviewed",
    r34_scene_descriptor_source: "manual_review",
    learning: "keep",
  },
  ...overrides,
});
const sceneTransport = (current = scene()) =>
  transport((q, v) => {
    if (/^\s*mutation/.test(q)) {
      Object.assign(current.custom_fields, v.input.custom_fields.partial || {});
      for (const k of v.input.custom_fields.remove || [])
        delete current.custom_fields[k];
      current.updated_at = "2026-01-01T00:00:01Z";
      return { sceneUpdate: { id: current.id } };
    }
    return { findScene: v.id === current.id ? structuredClone(current) : null };
  });

test(`${DESCRIPTOR} @0.9.20: capabilities envelope matches the registry and reads nothing`, () => {
  const { module, version } = owner(
    "scene-auto-tagger@0.9.20-descriptor-fixture",
  );
  const k = contract(DESCRIPTOR);
  const t = transport(() => assert.fail("capabilities must not query"));
  const r = module.run(
    { mode: k.interface.mode, kind: "capabilities" },
    t.runtime,
  );
  assert.equal(r.apiVersion, k.apiVersion);
  assert.equal(r.owner, k.interface.pluginId);
  assert.equal(r.ownerVersion, version);
  assert.equal(r.readOnly, true);
  for (const [field, value] of Object.entries(k.envelope))
    assert.equal(r[field], value, field);
  assert.ok(iso(r.observedAt));
  assert.equal(t.calls.length, 0);
});

test(`${DESCRIPTOR} @0.9.20: resolve and preview are read-only; errors are fixed codes`, () => {
  const { module } = owner("scene-auto-tagger@0.9.20-descriptor-fixture");
  const mode = contract(DESCRIPTOR).interface.mode;
  const t = sceneTransport();
  const resolved = module.run(
    { mode, kind: "resolve", sceneId: "647", query: "blow" },
    t.runtime,
  );
  assert.equal(resolved.readOnly, true);
  assert.ok(
    ["exact", "ambiguous", "similar_only", "no_match"].includes(
      resolved.resolution,
    ),
  );
  assert.ok(resolved.matches.length <= 30);
  const preview = module.run(
    {
      mode,
      kind: "preview",
      command: { sceneId: "647", add: ["acts:Blowjob"], remove: [] },
    },
    t.runtime,
  );
  assert.equal(preview.readOnly, true);
  assert.deepEqual(Object.keys(preview.preview.mutation).sort(), [
    "custom_fields",
    "id",
  ]);
  assert.equal(t.mutations().length, 0, "resolve and preview send no mutation");
  assert.ok(t.calls.every((c) => /findScene\(id:\$id\)/.test(c.query)));
  for (const [args, code] of [
    [{ mode, kind: "unknown" }, /DESCRIPTOR_INVALID_KIND/],
    [
      { mode, kind: "resolve", query: "x", extra: 1 },
      /DESCRIPTOR_INVALID_ARGUMENT/,
    ],
    [
      { mode, kind: "resolve", query: "x".repeat(101) },
      /DESCRIPTOR_INVALID_QUERY/,
    ],
    [
      {
        mode,
        kind: "preview",
        command: { sceneId: "abc", add: ["acts:Blowjob"], remove: [] },
      },
      /DESCRIPTOR_INVALID_SCENE/,
    ],
    [
      {
        mode,
        kind: "preview",
        command: { sceneId: "999", add: ["acts:Blowjob"], remove: [] },
      },
      /DESCRIPTOR_SCENE_NOT_FOUND/,
    ],
    [
      {
        mode,
        kind: "preview",
        command: { sceneId: "647", add: [], remove: [] },
      },
      /DESCRIPTOR_EMPTY_COMMAND/,
    ],
    [
      {
        mode,
        kind: "preview",
        command: {
          sceneId: "647",
          add: ["acts:Blowjob"],
          remove: [],
          approved: true,
        },
      },
      /DESCRIPTOR_INVALID_ARGUMENT/,
    ],
  ])
    assert.throws(() => module.run(args, t.runtime), code);
  const outside = sceneTransport(
    scene({ files: [{ path: "C:/Library/Other/x.mp4" }] }),
  );
  assert.throws(
    () =>
      module.run(
        {
          mode,
          kind: "preview",
          command: { sceneId: "647", add: ["acts:Blowjob"], remove: [] },
        },
        outside.runtime,
      ),
    /DESCRIPTOR_SCENE_INELIGIBLE/,
  );
  assert.equal(t.mutations().length + outside.mutations().length, 0);
});

test(`${DESCRIPTOR} @0.9.20: apply needs the exact approved plan and writes only two custom fields`, () => {
  const { module } = owner("scene-auto-tagger@0.9.20-descriptor-fixture");
  const mode = contract(DESCRIPTOR).interface.mode;
  const t = sceneTransport();
  const command = { sceneId: "647", add: ["acts:Blowjob"], remove: [] };
  const { preview } = module.run({ mode, kind: "preview", command }, t.runtime);
  const operationId = "00000000-0000-4000-8000-000000000001";
  assert.throws(
    () =>
      module.run(
        {
          mode,
          kind: "apply",
          command: { ...command, expected: preview.before },
          expectedPlan: preview,
        },
        t.runtime,
      ),
    /DESCRIPTOR_APPROVED_PLAN_CHANGED/,
    "no operation ID",
  );
  assert.throws(
    () =>
      module.run(
        {
          mode,
          kind: "apply",
          operationId,
          command: { ...command, expected: preview.before },
          expectedPlan: { ...preview, noOp: !preview.noOp },
        },
        t.runtime,
      ),
    /DESCRIPTOR_APPROVED_PLAN_CHANGED/,
    "a different plan",
  );
  assert.equal(t.mutations().length, 0);
  const applied = module.run(
    {
      mode,
      kind: "apply",
      operationId,
      command: { ...command, expected: preview.before },
      expectedPlan: preview,
    },
    t.runtime,
  );
  assert.equal(applied.status, "verified");
  assert.equal(applied.readOnly, false);
  const writes = t.mutations();
  assert.equal(writes.length, 1);
  assert.match(writes[0].query, /sceneUpdate\(input:\$input\)\{id\}/);
  assert.deepEqual(Object.keys(writes[0].variables.input).sort(), [
    "custom_fields",
    "id",
  ]);
  for (const field of Object.keys(
    writes[0].variables.input.custom_fields.partial || {},
  ))
    assert.ok(
      ["r34_sex_acts_positions", "r34_ending_descriptors"].includes(field),
      field,
    );
  // The write is read back after the mutation.
  assert.match(t.calls.at(-1).query, /findScene/);
});

test(`${DESCRIPTOR} @0.9.20: the companion's requests are accepted and its checks pass on real owner output`, async () => {
  const { module, version } = owner(
    "scene-auto-tagger@0.9.20-descriptor-fixture",
  );
  const t = sceneTransport();
  const descriptors = new DescriptorTransactions(
    stashFor((args) => module.run(args, t.runtime), version),
  );
  assert.equal(await descriptors.available(), true);
  const resolved = await descriptors.resolve({
    sceneId: "647",
    query: "Blowjob",
  });
  assert.ok(resolved.matches.length > 0);
  const preview = await descriptors.preview({
    sceneId: "647",
    add: ["acts:Blowjob"],
    remove: [],
  });
  assert.equal(preview.noOp ?? preview.preview?.noOp ?? false, false);
  assert.equal(t.mutations().length, 0);
  // A response claiming another owner version, or an oversized one, is refused.
  const wrong = new DescriptorTransactions(
    stashFor(
      (args) => ({ ...module.run(args, t.runtime), ownerVersion: "0.9.21" }),
      version,
    ),
  );
  await assert.rejects(
    wrong.resolve({ query: "Blowjob" }),
    /DESCRIPTOR_OWNER_INVALID/,
  );
  const huge = new DescriptorTransactions(
    stashFor(
      (args) => ({
        ...module.run(args, t.runtime),
        padding: "x".repeat(70000),
      }),
      version,
    ),
  );
  await assert.rejects(
    huge.resolve({ query: "Blowjob" }),
    /DESCRIPTOR_OWNER_INVALID/,
  );
  // A live version the registry does not approve is never invoked.
  let invoked = 0;
  const stale = new DescriptorTransactions(
    stashFor((args) => (invoked++, module.run(args, t.runtime)), "0.9.29"),
  );
  await assert.rejects(
    stale.resolve({ query: "Blowjob" }),
    /DESCRIPTOR_OWNER_UNAVAILABLE/,
  );
  assert.equal(invoked, 0);
});

// ---- auto-tagger.character-scenes @ 0.9.21 and 0.9.22 -------------------------

const CHARACTERS = "auto-tagger.character-scenes";
const tag = (id, name, extra = {}) => ({
  id,
  name,
  ignore_auto_tag: false,
  parents: [],
  ...extra,
});
const characterScenes = {
  10: {
    id: "10",
    updated_at: "2026-01-01T00:00:00Z",
    tags: [tag("1", "Tracer", { parents: [{ id: "99", name: "Characters" }] })],
  },
  11: { id: "11", updated_at: "2026-01-01T00:00:00Z", tags: [] },
  12: {
    id: "12",
    updated_at: "2026-01-01T00:00:00Z",
    tags: [tag("2", "Mystery Person")],
  },
  13: {
    id: "13",
    updated_at: "2026-01-01T00:00:00Z",
    tags: [tag("3", "Tracer", { ignore_auto_tag: true })],
  },
  14: {
    id: "14",
    updated_at: "2026-01-01T00:00:00Z",
    tags: [
      tag("4", "Overwatch", { parents: [{ id: "98", name: "Franchises" }] }),
    ],
  },
  15: { id: "999", updated_at: "2026-01-01T00:00:00Z", tags: [] },
};
const characterTransport = (drop = []) =>
  transport((q, v) => {
    const data = {};
    for (const [key, value] of Object.entries(v)) {
      const alias = "s" + key.slice(2);
      if (drop.includes(value)) continue;
      data[alias] = characterScenes[value]
        ? structuredClone(characterScenes[value])
        : null;
    }
    return data;
  });

for (const id of [
  "scene-auto-tagger@0.9.21-character-fixture",
  "scene-auto-tagger@0.9.22-character-fixture",
]) {
  const label = id.split("@")[1].split("-")[0];

  test(`${CHARACTERS} @${label}: capabilities envelope matches the registry exactly`, () => {
    const { module, version } = owner(id);
    const k = contract(CHARACTERS);
    const t = transport(() => assert.fail("capabilities must not query"));
    const r = module.run(
      { mode: k.interface.mode, kind: "capabilities" },
      t.runtime,
    );
    assert.equal(r.apiVersion, k.apiVersion);
    assert.equal(r.owner, k.interface.pluginId);
    assert.equal(r.ownerVersion, version);
    for (const [field, value] of Object.entries(k.envelope))
      assert.equal(r[field], value, field);
    assert.ok(iso(r.observedAt));
    assert.throws(
      () =>
        module.run(
          { mode: k.interface.mode, kind: "capabilities", sceneIds: ["1"] },
          t.runtime,
        ),
      /CHARACTER_IDENTITY_INVALID_ARGUMENT/,
    );
    assert.equal(t.calls.length, 0);
  });

  test(`${CHARACTERS} @${label}: bounded, deduplicated, one read-only query, honest per-scene status`, () => {
    const { module } = owner(id);
    const k = contract(CHARACTERS);
    const mode = k.interface.mode;
    const t = characterTransport(["14"]);
    const r = module.run(
      {
        mode,
        kind: "scenes",
        sceneIds: ["10", "11", "12", "10", "13", "14", "15", "77"],
      },
      t.runtime,
    );
    assert.equal(r.readOnly, true);
    assert.equal(t.calls.length, 1, "exactly one GraphQL request");
    assert.equal(t.mutations().length, 0);
    assert.match(t.calls[0].query, /^query\(/);
    assert.ok(
      [...t.calls[0].query.matchAll(/(\w+):(\w+)\(/g)].every(
        (m) => m[2] === "findScene",
      ),
      "only findScene lookups",
    );
    const byId = Object.fromEntries(r.scenes.map((s) => [s.sceneId, s]));
    assert.deepEqual(
      r.scenes.map((s) => s.sceneId),
      ["10", "11", "12", "13", "14", "15", "77"],
      "each ID once, in order",
    );
    assert.equal(byId["10"].presence, "present");
    assert.equal(
      byId["11"].presence,
      "absent",
      "no tags at all is confirmed absence",
    );
    assert.equal(
      byId["12"].presence,
      "unknown",
      "an unrecognised tag is not absence",
    );
    assert.equal(
      byId["13"].presence,
      "unknown",
      "ignored inference is not absence",
    );
    assert.equal(
      byId["14"].status,
      "unavailable",
      "a missing alias is unavailable",
    );
    assert.equal(
      byId["15"].status,
      "unavailable",
      "a mismatched scene is not trusted",
    );
    assert.equal(byId["77"].status, "not_found");
    for (const [args, code] of [
      [
        { mode, kind: "scenes", sceneIds: [] },
        /CHARACTER_IDENTITY_INVALID_IDS/,
      ],
      [
        {
          mode,
          kind: "scenes",
          sceneIds: Array.from({ length: k.envelope.maxScenes + 1 }, (_, i) =>
            String(i + 1),
          ),
        },
        /CHARACTER_IDENTITY_INVALID_IDS/,
      ],
      [
        { mode, kind: "scenes", sceneIds: ["abc"] },
        /CHARACTER_IDENTITY_INVALID_IDS/,
      ],
      [
        { mode, kind: "tags", tagIds: ["1"] },
        /CHARACTER_IDENTITY_INVALID_(ARGUMENT|IDS)/,
      ],
    ])
      assert.throws(() => module.run(args, t.runtime), code);
    assert.equal(t.calls.length, 1, "rejected requests send nothing");
  });

  test(`${CHARACTERS} @${label}: the companion discovers, validates and projects real owner output`, async () => {
    const { module, version } = owner(id);
    const t = characterTransport();
    const stash = stashFor((args) => module.run(args, t.runtime), version);
    const adapters = new PluginAdapters(stash);
    const caps = await adapters.capabilities();
    assert.equal(
      caps.capabilities.find((c) => c.id === "characters").state,
      "available",
    );
    const read = await adapters.read("characters", {
      sceneIds: ["10", "11", "12"],
    });
    assert.equal(read.status, "available");
    assert.equal(read.ownerVersion, version);
    assert.equal(read.readOnly, true);
    assert.equal(t.mutations().length, 0);
    // The only companion requests were inventory checks and owner operations.
    assert.ok(
      stash.queries.every(
        (x) =>
          x.q === "{plugins{id version enabled}}" ||
          x.q.includes("runPluginOperation"),
      ),
    );
    // An owner reporting a different version than the live plugin is refused.
    const liar = new PluginAdapters(
      stashFor(
        (args) => ({ ...module.run(args, t.runtime), ownerVersion: "0.9.20" }),
        version,
      ),
    );
    await liar.capabilities();
    assert.equal(
      (await liar.read("characters", { sceneIds: ["10"] })).status,
      "unavailable",
    );
    // An owner whose envelope differs from the registry contract is refused.
    const drifted = new PluginAdapters(
      stashFor(
        (args) => ({ ...module.run(args, t.runtime), maxScenes: 50 }),
        version,
      ),
    );
    await drifted.capabilities();
    assert.equal(
      (await drifted.read("characters", { sceneIds: ["10"] })).status,
      "unavailable",
    );
  });
}

// ---- contracts without executable owner source -------------------------------

for (const id of [
  "auto-tagger.descriptor-review",
  "auto-tagger.character-tags",
  "variants.family-read",
  "preferences.scene-read",
])
  test(`${id}: no executable owner source, so it stays unresolved and fails closed`, () => {
    const k = contract(id);
    assert.equal(k.status, "unresolved");
    assert.deepEqual([...k.validation.implementations], []);
    // No executable implementation is linked, so nothing can mark it verified.
    assert.ok(k.statusReason.length > 20);
    for (const m of REGISTRY.components[k.provider].implementations)
      if (m.kind === "repo-fixture") {
        const text = fs.readFileSync(
          new URL(`../${m.fixture}`, import.meta.url),
          "utf8",
        );
        if (k.interface.mode !== "character_identity_v1")
          assert.ok(
            !text.includes(k.interface.mode),
            `${m.id} mentions ${k.interface.mode}`,
          );
      }
  });

// Published sources examined for the owner APIs. Run when the pinned provider
// source is present (npm run compatibility:fetch); otherwise reported skipped.
for (const [implementationId, modes] of [
  [
    "scene-auto-tagger@0.6.2-public",
    ["ai_read_v1", "character_identity_v1", "descriptor_transaction_v1"],
  ],
  ["scene-metadata-variants-v1@0.5.22-public", ["ai_read_v1"]],
]) {
  const found = locate(REGISTRY, implementationId);
  test(
    `${implementationId}: the published source does not provide ${modes.join(", ")}`,
    {
      skip:
        !found &&
        "pinned provider source not present (npm run compatibility:fetch)",
    },
    () => {
      const m = implementation(implementationId);
      const text = Object.keys(m.files)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(`${found.dir}/${f}`, "utf8"))
        .join("\n");
      for (const mode of modes)
        assert.ok(!text.includes(mode), `${mode} unexpectedly present`);
    },
  );
}
