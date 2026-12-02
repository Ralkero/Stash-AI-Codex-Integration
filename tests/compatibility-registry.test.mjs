import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  REGISTRY,
  COMPANION_VERSION,
  accepts,
  approvedVersions,
  baselineVersion,
  contract,
  environment,
  loadRegistry,
  validateRegistry,
} from "../service/compatibility.mjs";
import {
  AUDITED_PLUGINS,
  TagCleanupAdapter,
} from "../service/tag-cleanup-adapter.mjs";
import { DESCRIPTOR_OWNER_VERSION } from "../service/descriptor-transactions.mjs";
import { TESTED_RUNTIME } from "../service/runtime.mjs";
import { VERSION } from "../service/main.mjs";

const root = new URL("../", import.meta.url);
const raw = JSON.parse(
  await fs.readFile(new URL("compatibility/registry.json", root), "utf8"),
);
const range = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => `0.9.${from + i}`);

// The gate tables exactly as they were hard-coded before the registry existed
// (commit 4c49147). The registry must answer every question the same way.
const BEFORE = {
  "auto-tagger.descriptor-review": {
    plugin: "scene-auto-tagger",
    mode: "ai_read_v1",
    baseline: "0.9.20",
    versions: range(20, 28),
  },
  "auto-tagger.character-scenes": {
    plugin: "scene-auto-tagger",
    mode: "character_identity_v1",
    baseline: "0.9.21",
    versions: range(21, 28),
  },
  "auto-tagger.character-tags": {
    plugin: "scene-auto-tagger",
    mode: "character_identity_v1",
    baseline: "0.9.24",
    versions: range(24, 28),
  },
  "auto-tagger.descriptor-transactions": {
    plugin: "scene-auto-tagger",
    mode: "descriptor_transaction_v1",
    baseline: "0.9.20",
    versions: range(20, 28),
  },
  "variants.family-read": {
    plugin: "scene-metadata-variants-v1",
    mode: "ai_read_v1",
    baseline: "0.5.27",
    versions: ["0.5.27"],
  },
  "preferences.scene-read": {
    plugin: "scene-preferences",
    mode: "preferences_get",
    baseline: "0.3.1",
    versions: ["0.3.1"],
  },
};
const BEFORE_CLEANUP_PLUGINS = {
  CommunityScriptsUILibrary: "1.0.0",
  stats: "1.1",
  "custom-stash-diagnostics": "0.2.5",
  "embedded-audio-metadata": "0.1.2",
  "scene-auto-tagger": "0.9.24",
  "scene-filename-editor": "0.1.0",
  "scene-metadata-variants-v1": "0.5.27",
  "scene-preferences": "0.3.1",
  "scene-subtitle-importer": "0.2.0",
  "scene-title-overlay": "1.6.2",
  "scenes-default-sort": "1.0.0",
  "stash-ai-command-center": VERSION,
  "stash-custom-core": "0.1.0",
  "stash-granular-volume": "1.0.1",
  "stash-image-slideshow": "0.6.0",
  "stash-library-health": "0.1.3",
  "stash-media-inbox": "0.1.3",
  "stash-more-like-this": "0.1.1",
  "stash-quick-tasks": "0.3.1",
  "stash-review-center": "0.1.4",
  "stash-root-redirect": "1.0.0",
  "stash-session-queue": "1.8.5",
  "stash-shortcut-manager": "0.1.3",
  "stash-toolbar-order": "0.1.0",
  "stash-video-enhancer": "1.2.1",
  "stash-vocabulary-labels": "1.0.1",
};
const PROBES = [
  ...range(0, 40),
  "0.5.21",
  "0.5.22",
  "0.5.24",
  "0.5.27",
  "0.5.28",
  "0.3.0",
  "0.3.1",
  "0.2.0",
  "0.6.2",
  "0.9.28 ",
  " 0.9.28",
  "v0.9.28",
  "0.9.280",
  "0.9.2",
  "0.9",
  "",
  null,
  undefined,
  28,
];

test("every owner gate answers exactly as the pre-registry tables did", () => {
  for (const [id, before] of Object.entries(BEFORE)) {
    const k = contract(id);
    assert.equal(k.interface.pluginId, before.plugin, id);
    assert.equal(k.interface.mode, before.mode, id);
    assert.equal(baselineVersion(id), before.baseline, id);
    assert.deepEqual([...approvedVersions(id)], before.versions, id);
    for (const v of PROBES)
      assert.equal(accepts(id, v), before.versions.includes(v), `${id} ${v}`);
  }
  assert.equal(DESCRIPTOR_OWNER_VERSION, "0.9.20");
  assert.equal(TESTED_RUNTIME, "0.163.0-alpha.11");
  assert.equal(baselineVersion("companion.codex-runtime"), TESTED_RUNTIME);
  assert.equal(COMPANION_VERSION, VERSION);
  assert.deepEqual(
    [...contract("companion.stash-graphql").startupRequires.sceneUpdateInput],
    ["id", "title", "details", "rating100", "tag_ids", "studio_id", "groups"],
  );
});

test("the cleanup environment gate accepts and rejects exactly as before", async () => {
  assert.deepEqual({ ...AUDITED_PLUGINS }, BEFORE_CLEANUP_PLUGINS);
  const env = environment("scene-tag-cleanup");
  assert.deepEqual(
    { ...env.stash },
    {
      version: "v0.31.1-native-audio.12",
      hash: "navigation-lifecycle-v12",
    },
  );
  const answer = (version, plugins) =>
    new TagCleanupAdapter({
      query: async () => ({
        version,
        plugins,
        configuration: { plugins: {} },
      }),
    })
      .environment()
      .then(
        () => "ok",
        (e) => e.message,
      );
  const audited = () =>
    Object.entries(BEFORE_CLEANUP_PLUGINS).map(([id, version]) => ({
      id,
      version,
      enabled: true,
      hooks: null,
    }));
  const native = { ...env.stash };
  assert.equal(await answer(native, audited()), "ok");
  for (const v of range(20, 32)) {
    const plugins = audited();
    plugins.find((p) => p.id === "scene-auto-tagger").version = v;
    const expected = range(24, 28).includes(v)
      ? "ok"
      : "CLEANUP_OWNER_UNTESTED";
    assert.equal(await answer(native, plugins), expected, v);
  }
  for (const v of ["0.5.22", "0.5.24", "0.5.28"]) {
    const plugins = audited();
    plugins.find((p) => p.id === "scene-metadata-variants-v1").version = v;
    assert.equal(await answer(native, plugins), "CLEANUP_OWNER_UNTESTED", v);
  }
  for (const [label, change] of [
    [
      "unlisted version",
      (p) => (p.find((x) => x.id === "stash-session-queue").version = "1.7.2"),
    ],
    [
      "unlisted plugin",
      (p) =>
        p.push({
          id: "new-plugin",
          version: "1.0.0",
          enabled: true,
          hooks: null,
        }),
    ],
    [
      "hooks",
      (p) =>
        (p.find((x) => x.id === "stats").hooks = [
          { hooks: ["Scene.Update.Post"] },
        ]),
    ],
    [
      "owner disabled",
      (p) => (p.find((x) => x.id === "scene-auto-tagger").enabled = false),
    ],
  ]) {
    const plugins = audited();
    change(plugins);
    assert.notEqual(await answer(native, plugins), "ok", label);
  }
  // A disabled unlisted plugin is ignored, as before.
  const plugins = audited();
  plugins.push({ id: "new-plugin", version: "9", enabled: false, hooks: null });
  assert.equal(await answer(native, plugins), "ok");
  for (const version of [
    { version: "v0.31.1-native-audio.4", hash: "audio-waveform-cache-v4" },
    { version: "v0.31.1-native-audio.12", hash: "other" },
    null,
  ])
    assert.equal(await answer(version, audited()), "CLEANUP_NATIVE_UNTESTED");
});

test("the loaded registry is frozen and references resolve", () => {
  assert.ok(Object.isFrozen(REGISTRY));
  assert.ok(
    Object.isFrozen(contract("auto-tagger.character-scenes").approvedVersions),
  );
  assert.throws(() => {
    contract("auto-tagger.character-scenes").approvedVersions.push("0.9.99");
  }, TypeError);
  assert.equal(accepts("auto-tagger.character-scenes", "0.9.99"), false);
  const env = environment("scene-tag-cleanup");
  assert.deepEqual(
    [...env.enabledPluginAllowlist["scene-auto-tagger"]],
    [...approvedVersions("auto-tagger.character-tags")],
  );
  assert.deepEqual(
    [...env.enabledPluginAllowlist["stash-ai-command-center"]],
    [VERSION],
  );
  assert.throws(() => contract("nope.nope"), /COMPATIBILITY_CONTRACT_UNKNOWN/);
  assert.throws(() => environment("nope"), /COMPATIBILITY_ENVIRONMENT_UNKNOWN/);
  // Contracts without a version list never approve anything.
  assert.equal(accepts("variants.session-queue", "1.8.5"), false);
  assert.equal(
    accepts("companion.stash-graphql", "v0.31.1-native-audio.12"),
    false,
  );
});

test("published and installed-but-unapproved owners stay rejected", () => {
  // Public releases and copies examined on 2026-12-02 that do not provide the
  // approved owner contracts. None may become compatible by version alone.
  for (const [id, versions] of [
    ["auto-tagger.descriptor-review", ["0.6.2", "0.9.16"]],
    ["auto-tagger.character-scenes", ["0.6.2", "0.9.16", "0.9.20"]],
    ["auto-tagger.character-tags", ["0.6.2", "0.9.16", "0.9.23"]],
    ["auto-tagger.descriptor-transactions", ["0.6.2", "0.9.16"]],
    ["variants.family-read", ["0.5.22", "0.5.24"]],
    ["preferences.scene-read", ["0.2.0"]],
  ])
    for (const v of versions) assert.equal(accepts(id, v), false, `${id} ${v}`);
  const tagger = REGISTRY.components["scene-auto-tagger"];
  assert.equal(tagger.published.version, "0.6.2");
  assert.equal(
    tagger.implementations.find((m) => m.version === "0.6.2").status,
    "incompatible",
  );
  for (const id of [
    "auto-tagger.descriptor-review",
    "auto-tagger.character-tags",
    "variants.family-read",
    "preferences.scene-read",
  ]) {
    assert.equal(contract(id).status, "unresolved", id);
    assert.ok(contract(id).statusReason.length > 20, id);
  }
});

test("the registry never records installed state", () => {
  const text = JSON.stringify(raw);
  for (const word of ["installedVersion", '"installed"'])
    assert.ok(!text.includes(word), word);
  for (const c of Object.values(raw.components))
    for (const m of c.implementations)
      assert.ok(
        !["verified-installed", "unverified-installed"].includes(m.status),
      );
});

// ---- validator ---------------------------------------------------------------

const mutate = (change) => {
  const copy = structuredClone(raw);
  change(copy);
  return validateRegistry(copy, { packageVersion: VERSION });
};
test("the shipped registry is valid", () => {
  assert.deepEqual(validateRegistry(raw, { packageVersion: VERSION }), []);
});
for (const [label, change, pattern] of [
  ["wrong schema", (r) => (r.schema = 2), /schema must be 1/],
  [
    "unknown status",
    (r) =>
      (r.contracts["auto-tagger.character-scenes"].status = "probably-fine"),
    /unknown status/,
  ],
  [
    "installed state in registry",
    (r) =>
      (r.contracts["auto-tagger.character-scenes"].status =
        "verified-installed"),
    /installed states are evidence/,
  ],
  [
    "duplicate approved version",
    (r) =>
      r.contracts["auto-tagger.character-scenes"].approvedVersions.push(
        "0.9.22",
      ),
    /duplicates/,
  ],
  [
    "approved without evidence",
    (r) =>
      r.contracts["auto-tagger.character-scenes"].approvedVersions.push(
        "0.9.29",
      ),
    /0\.9\.29 has no implementation record/,
  ],
  [
    "baseline not approved",
    (r) =>
      (r.contracts["auto-tagger.character-scenes"].baselineVersion = "0.9.20"),
    /baselineVersion must be approved/,
  ],
  [
    "verified without implementation",
    (r) =>
      (r.contracts["auto-tagger.descriptor-review"].status = "verified-source"),
    /needs at least one verified implementation/,
  ],
  [
    "unresolved without reason",
    (r) => delete r.contracts["variants.family-read"].statusReason,
    /needs statusReason/,
  ],
  [
    "overlapping operation",
    (r) =>
      r.contracts["auto-tagger.character-tags"].interface.kinds.push("scenes"),
    /already defined by/,
  ],
  [
    "unknown provider",
    (r) => (r.contracts["variants.family-read"].provider = "ghost"),
    /unknown provider/,
  ],
  [
    "plugin mismatch",
    (r) =>
      (r.contracts["variants.family-read"].interface.pluginId =
        "scene-auto-tagger"),
    /provider's pluginId/,
  ],
  [
    "bad hash",
    (r) =>
      (r.components["stash-session-queue"].implementations[0].files[
        "stash-session-queue.js"
      ] = "abc"),
    /bad sha256/,
  ],
  [
    "short ref",
    (r) =>
      (r.components["stash-session-queue"].implementations[0].ref = "be82aab"),
    /full commit/,
  ],
  [
    "audit record claimed verified",
    (r) =>
      (r.components["scene-preferences"].implementations[0].status =
        "verified-source"),
    /only an executable source/,
  ],
  [
    "unknown implementation reference",
    (r) =>
      r.contracts[
        "auto-tagger.character-scenes"
      ].validation.implementations.push("scene-auto-tagger@9"),
    /unknown implementation/,
  ],
  [
    "foreign implementation",
    (r) =>
      r.contracts[
        "auto-tagger.character-scenes"
      ].validation.implementations.push("stash-session-queue@1.8.5-public"),
    /neither party/,
  ],
  [
    "environment plugin without versions",
    (r) =>
      (r.environments["scene-tag-cleanup"].enabledPluginAllowlist.stats = []),
    /needs a version list/,
  ],
  [
    "required plugin differs",
    (r) =>
      (r.environments["scene-tag-cleanup"].requiredPlugins[
        "scene-metadata-variants-v1"
      ] = ["0.5.28"]),
    /differs from its allowlist/,
  ],
  [
    "duplicate plugin id",
    (r) =>
      (r.components["stash-image-slideshow"].pluginId = "stash-session-queue"),
    /also declared by/,
  ],
])
  test(`the validator rejects: ${label}`, () => {
    const errors = mutate(change);
    assert.ok(
      errors.some((e) => pattern.test(e)),
      errors.join("\n"),
    );
  });

test("an unreadable or invalid registry stops loading instead of opening gates", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-registry-"));
  try {
    const file = path.join(dir, "registry.json");
    const packagePath = new URL("package.json", root);
    await fs.writeFile(file, "{ not json");
    assert.throws(
      () => loadRegistry({ path: file, packagePath }),
      /COMPATIBILITY_REGISTRY_UNREADABLE/,
    );
    const broken = structuredClone(raw);
    broken.contracts["auto-tagger.character-scenes"].approvedVersions.push(
      "0.9.99",
    );
    await fs.writeFile(file, JSON.stringify(broken));
    assert.throws(
      () => loadRegistry({ path: file, packagePath }),
      (e) =>
        e.message === "COMPATIBILITY_REGISTRY_INVALID" && e.details.length > 0,
    );
    await fs.writeFile(file, JSON.stringify(raw));
    assert.equal(
      loadRegistry({ path: file, packagePath }).revision,
      raw.revision,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("no owner gate is hard-coded outside the registry loader", async () => {
  const dir = new URL("service/", root);
  const allowed = new Map([
    // The companion's own version, not a gate.
    ["main.mjs", [/export const VERSION = "\d+\.\d+\.\d+";/]],
    ["runtime.mjs", [/version: "\d+\.\d+\.\d+" \}/]],
  ]);
  for (const name of await fs.readdir(dir)) {
    if (!name.endsWith(".mjs") || name === "compatibility.mjs") continue;
    const text = await fs.readFile(new URL(name, dir), "utf8");
    const lines = text.split("\n");
    for (const [i, line] of lines.entries()) {
      const where = `service/${name}:${i + 1}`;
      if (/"v?\d+\.\d+\.\d+[^"]*"/.test(line) && !/127\.0\.0\.1/.test(line))
        assert.ok(
          (allowed.get(name) || []).some((p) => p.test(line)),
          `${where} hard-codes a version: ${line.trim()}`,
        );
      assert.doesNotMatch(
        line,
        /"(ai_read_v1|character_identity_v1|descriptor_transaction_v1|preferences_get)"|native-audio\.|navigation-lifecycle/,
        `${where} hard-codes an owner operation or build`,
      );
    }
  }
});

test("both installers deploy the registry the service loads at start", async () => {
  const windows = await fs.readFile(
    new URL("windows/Install.ps1", root),
    "utf8",
  );
  const linux = await fs.readFile(new URL("linux/install.sh", root), "utf8");
  assert.match(windows, /foreach \(\$name in @\([^)]*'compatibility'/);
  assert.match(linux, /for name in [^;]*\bcompatibility\b/);
});

// Repository files the registry identifies by hash must check out with the
// same bytes on every OS. A file left to text=auto gets CRLF line endings on
// Windows, so its hash no longer matches and compatibility:check fails there.
test("every repository file the registry hashes has a fixed line ending", (t) => {
  const files = Object.values(REGISTRY.components).flatMap((c) =>
    c.implementations.flatMap((m) => [m.fixture, m.patch].filter(Boolean)),
  );
  assert.ok(files.length > 0, "the registry hashes repository files");
  let out;
  try {
    out = execFileSync("git", ["check-attr", "text", "eol", "--", ...files], {
      cwd: new URL(".", root),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return t.skip("not a git checkout");
  }
  const attrs = new Map();
  for (const line of out.trim().split("\n")) {
    const [file, name, value] = line.split(": ");
    attrs.set(`${file} ${name}`, value);
  }
  for (const file of files)
    assert.ok(
      attrs.get(`${file} eol`) === "lf" || attrs.get(`${file} text`) === "unset",
      `${file} needs a fixed line ending in .gitattributes (text eol=lf or -text)`,
    );
});
