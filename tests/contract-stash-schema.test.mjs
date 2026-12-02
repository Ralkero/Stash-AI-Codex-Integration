// Contract companion.stash-graphql: the GraphQL surface the companion uses,
// checked two ways. (1) Always: every root field the service sends is
// declared in the registry, so a new dependency cannot appear unrecorded.
// (2) When the pinned native-audio schema files are present: the published
// fork's schema provides every declared field and input field.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { REGISTRY, contract } from "../service/compatibility.mjs";
import { locate } from "../scripts/lib/compat-providers.mjs";

const CONTRACT = "companion.stash-graphql";
const k = contract(CONTRACT);
const ROOT_FIELD =
  /(?:^|[{\s,])(?:\w+\s*:\s*)?(find[A-Z]\w*|\w+(?:Update|Destroy|Create|Merge)|runPluginOperation|configurePlugin|reloadPlugins|plugins|configuration|version|__type)\s*[({]/g;

// String and template literals of a JavaScript source, without evaluating it.
function literals(source) {
  const out = [];
  const pattern =
    /`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
  for (const m of source.matchAll(pattern)) out.push(m[0].slice(1, -1));
  return out;
}

test(`${CONTRACT}: every GraphQL root field the service sends is declared in the registry`, () => {
  const declared = new Set([
    ...k.interface.queryFields,
    ...k.interface.mutationFields,
    "__type",
  ]);
  const used = new Map();
  const dir = new URL("../service/", import.meta.url);
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".mjs")) continue;
    for (const text of literals(fs.readFileSync(new URL(name, dir), "utf8")))
      if (/[{}]/.test(text))
        for (const m of text.matchAll(ROOT_FIELD)) used.set(m[1], name);
  }
  // Fields reached through a computed name (entity lookups by kind).
  for (const field of [
    "findStudio",
    "findStudios",
    "findGroup",
    "findGroups",
    "findPerformer",
    "findPerformers",
  ])
    used.set(field, "stash.mjs (computed)");
  const undeclared = [...used].filter(([field]) => !declared.has(field));
  assert.deepEqual(
    undeclared,
    [],
    "undeclared root fields; add them to the registry contract",
  );
  for (const field of [
    "findScene",
    "findScenes",
    "sceneUpdate",
    "bulkSceneUpdate",
    "tagsDestroy",
    "runPluginOperation",
    "findAudios",
  ])
    assert.ok(
      used.has(field),
      `${field} is no longer used; remove it from the registry`,
    );
});

// A small SDL reader: type/input/extend blocks and their field names.
function readSchema(dir, files) {
  const types = new Map();
  for (const rel of files) {
    let text = fs.readFileSync(path.join(dir, rel), "utf8");
    text = text
      .replace(/"""[\s\S]*?"""/g, "")
      .replace(/"(?:\\.|[^"\\\n])*"/g, "")
      .replace(/#[^\n]*/g, "");
    for (const m of text.matchAll(
      /\b(?:extend\s+)?(type|input)\s+(\w+)[^{]*\{([^{}]*)\}/g,
    )) {
      let body = m[3];
      while (/\([^()]*\)/.test(body)) body = body.replace(/\([^()]*\)/g, "");
      const fields = types.get(m[2]) || new Map();
      for (const f of body.matchAll(/(\w+)\s*:\s*([\w[\]!]+)/g))
        fields.set(f[1], f[2]);
      types.set(m[2], fields);
    }
  }
  return types;
}

for (const id of k.validation.implementations) {
  const found = locate(REGISTRY, id);
  const m = REGISTRY.components[k.provider].implementations.find(
    (x) => x.id === id,
  );
  test(
    `${CONTRACT} against ${id}: the schema provides every declared field`,
    {
      skip:
        !found &&
        "pinned provider source not present (npm run compatibility:fetch)",
    },
    () => {
      const schema = readSchema(found.dir, Object.keys(m.files));
      const query = schema.get("Query"),
        mutation = schema.get("Mutation");
      assert.ok(query && mutation, "Query and Mutation parsed");
      for (const field of k.interface.queryFields)
        assert.ok(query.has(field), `Query.${field}`);
      for (const field of k.interface.mutationFields)
        assert.ok(mutation.has(field), `Mutation.${field}`);
      for (const [type, fields] of Object.entries(k.interface.types)) {
        assert.ok(schema.has(type), type);
        for (const field of fields)
          assert.ok(schema.get(type).has(field), `${type}.${field}`);
      }
      for (const field of k.startupRequires.sceneUpdateInput)
        assert.ok(
          schema.get("SceneUpdateInput").has(field),
          `SceneUpdateInput.${field}`,
        );
      // version{version} is nullable in this schema, which is why startup
      // treats a missing version as incompatible rather than assuming one.
      assert.equal(schema.get("Version").get("version"), "String");
      assert.equal(schema.get("Plugin").get("version"), "String");
    },
  );
}
