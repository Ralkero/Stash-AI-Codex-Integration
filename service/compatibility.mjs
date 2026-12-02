// Loads and validates compatibility/registry.json, the single source of every
// owner version gate, owner API identifier and environment allowlist used by
// the companion. Approval is exact: a version is accepted only when it is
// listed. The registry is read once at start; an invalid registry stops the
// companion rather than leaving gates undefined.
import fs from "node:fs";

const ROOT = new URL("../", import.meta.url);
export const REGISTRY_PATH = new URL("compatibility/registry.json", ROOT);

export const STATUSES = Object.freeze([
  "verified-source",
  "verified-installed",
  "unverified-installed",
  "incompatible",
  "unavailable",
  "unresolved",
  "standalone",
]);
const DEPENDENCIES = ["required", "optional", "informational", "none"];
const KINDS = [
  "companion",
  "stash-server",
  "stash-plugin",
  "runtime",
  "android-app",
];
const IMPLEMENTATION_KINDS = [
  "published-source",
  "repo-fixture",
  "audit-record",
  "pinned-binary",
];
const INTERFACES = [
  "graphql-schema",
  "plugin-operation",
  "browser-global",
  "web-ui",
  "process",
];
const ID = /^[a-z0-9][a-z0-9.-]{0,79}$/;
const CONTRACT_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const PATH = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strings = (v) =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

// Returns a list of problems; empty means valid. Used by the loader and by
// `npm run compatibility:check`, so both apply exactly the same rules.
export function validateRegistry(r, { packageVersion } = {}) {
  const errors = [];
  const fail = (where, message) => errors.push(`${where}: ${message}`);
  if (!plain(r)) return ["registry: not an object"];
  if (r.schema !== 1) fail("registry", "schema must be 1");
  if (typeof r.revision !== "string" || !r.revision)
    fail("registry", "revision missing");
  if (!plain(r.components)) fail("registry", "components missing");
  if (!plain(r.contracts)) fail("registry", "contracts missing");
  if (!plain(r.environments)) fail("registry", "environments missing");
  if (errors.length) return errors;

  const implementationIds = new Map();
  const pluginIds = new Map();
  for (const [cid, c] of Object.entries(r.components)) {
    const at = `components.${cid}`;
    if (!ID.test(cid)) fail(at, "invalid id");
    if (!plain(c)) {
      fail(at, "not an object");
      continue;
    }
    if (!KINDS.includes(c.kind)) fail(at, `unknown kind ${c.kind}`);
    if (c.repository !== null && !REPO.test(c.repository || ""))
      fail(at, "repository must be owner/name or null");
    if (c.pluginId !== null && c.pluginId !== undefined) {
      if (!ID.test(c.pluginId) && !/^[A-Za-z][A-Za-z0-9-]*$/.test(c.pluginId))
        fail(at, "invalid pluginId");
      if (pluginIds.has(c.pluginId))
        fail(
          at,
          `pluginId ${c.pluginId} also declared by ${pluginIds.get(c.pluginId)}`,
        );
      pluginIds.set(c.pluginId, cid);
    }
    if (c.published !== null) {
      if (!plain(c.published)) fail(at, "published must be an object or null");
      else {
        if (
          c.published.version !== null &&
          !VERSION.test(c.published.version || "")
        )
          fail(at, "published.version invalid");
        if (!COMMIT.test(c.published.ref || ""))
          fail(at, "published.ref must be a full commit");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(c.published.observedAt || ""))
          fail(at, "published.observedAt must be a date");
      }
    }
    if (!Array.isArray(c.implementations)) {
      fail(at, "implementations must be an array");
      continue;
    }
    const versions = new Set();
    for (const [i, m] of c.implementations.entries()) {
      const where = `${at}.implementations[${i}]`;
      if (!plain(m)) {
        fail(where, "not an object");
        continue;
      }
      if (
        !ID.test(m.id?.replace("@", ".") || "") ||
        !m.id.startsWith(cid + "@")
      )
        fail(where, "id must be <component>@<label>");
      if (implementationIds.has(m.id))
        fail(where, `duplicate implementation ${m.id}`);
      implementationIds.set(m.id, { component: cid, ...m });
      if (!VERSION.test(m.version || "")) fail(where, "version invalid");
      if (!IMPLEMENTATION_KINDS.includes(m.kind))
        fail(where, `unknown kind ${m.kind}`);
      if (!STATUSES.includes(m.status))
        fail(where, `unknown status ${m.status}`);
      if (typeof m.evidence !== "string" || m.evidence.length < 10)
        fail(where, "evidence must explain the status");
      const key = `${m.version}|${m.kind}`;
      if (versions.has(key))
        fail(where, `two ${m.kind} records for ${m.version}`);
      versions.add(key);
      if (m.kind === "published-source") {
        if (!REPO.test(m.repository || "")) fail(where, "repository required");
        if (!COMMIT.test(m.ref || "")) fail(where, "ref must be a full commit");
        if (!plain(m.files) || !Object.keys(m.files).length)
          fail(where, "files required");
      }
      if (
        m.kind === "repo-fixture" &&
        (!PATH.test(m.fixture || "") || !SHA256.test(m.sha256 || ""))
      )
        fail(where, "fixture path and sha256 required");
      if (
        m.patch !== undefined &&
        (!PATH.test(m.patch) || !SHA256.test(m.sha256 || ""))
      )
        fail(where, "patch path and sha256 required");
      for (const [file, digest] of Object.entries(
        m.files || m.binaryHashes || {},
      )) {
        if (!PATH.test(file)) fail(where, `bad file path ${file}`);
        if (!SHA256.test(digest)) fail(where, `bad sha256 for ${file}`);
      }
      if (
        m.status === "verified-source" &&
        !["published-source", "repo-fixture"].includes(m.kind)
      )
        fail(where, "only an executable source can be verified-source");
      if (["verified-installed", "unverified-installed"].includes(m.status))
        fail(where, "installed states are evidence, never registry content");
    }
  }

  const operations = new Map();
  for (const [kid, k] of Object.entries(r.contracts)) {
    const at = `contracts.${kid}`;
    if (!CONTRACT_ID.test(kid)) fail(at, "id must be <area>.<name>");
    if (!plain(k)) {
      fail(at, "not an object");
      continue;
    }
    if (k.consumer !== null && !r.components[k.consumer])
      fail(at, `unknown consumer ${k.consumer}`);
    if (!r.components[k.provider]) fail(at, `unknown provider ${k.provider}`);
    if (!DEPENDENCIES.includes(k.dependency))
      fail(at, `unknown dependency ${k.dependency}`);
    if (!STATUSES.includes(k.status)) fail(at, `unknown status ${k.status}`);
    if (["verified-installed", "unverified-installed"].includes(k.status))
      fail(at, "installed states are evidence, never registry content");
    if (
      k.status === "unresolved" &&
      (typeof k.statusReason !== "string" || !k.statusReason)
    )
      fail(at, "unresolved needs statusReason");
    if (!plain(k.interface) || !INTERFACES.includes(k.interface.type))
      fail(at, "interface.type invalid");
    if (k.apiVersion !== null && !Number.isInteger(k.apiVersion))
      fail(at, "apiVersion must be an integer or null");
    if (!strings(k.behavior) || !k.behavior.length)
      fail(at, "behavior required");
    if (
      !plain(k.validation) ||
      !strings(k.validation.tests) ||
      !strings(k.validation.implementations)
    )
      fail(at, "validation.tests and validation.implementations required");
    else
      for (const impl of k.validation.implementations) {
        const m = implementationIds.get(impl);
        if (!m) fail(at, `unknown implementation ${impl}`);
        else if (![k.provider, k.consumer].includes(m.component))
          fail(at, `${impl} belongs to neither party`);
      }
    if (
      k.status === "verified-source" &&
      !k.validation?.implementations?.length
    )
      fail(at, "verified-source needs at least one verified implementation");
    if (k.approvedVersions !== null) {
      if (!strings(k.approvedVersions) || !k.approvedVersions.length)
        fail(at, "approvedVersions must be a non-empty list or null");
      else {
        if (new Set(k.approvedVersions).size !== k.approvedVersions.length)
          fail(at, "approvedVersions has duplicates");
        for (const v of k.approvedVersions)
          if (!VERSION.test(v)) fail(at, `bad version ${v}`);
        if (!k.approvedVersions.includes(k.baselineVersion))
          fail(at, "baselineVersion must be approved");
        // Every approved version must be accounted for by some evidence.
        const known = new Set(
          r.components[k.provider]?.implementations.map((m) => m.version),
        );
        for (const v of k.approvedVersions)
          if (!known.has(v))
            fail(at, `approved ${v} has no implementation record`);
      }
    }
    if (k.interface?.type === "plugin-operation") {
      const pid = k.interface.pluginId;
      if (r.components[k.provider]?.pluginId !== pid)
        fail(at, "interface.pluginId must be the provider's pluginId");
      if (typeof k.interface.mode !== "string" || !k.interface.mode)
        fail(at, "mode required");
      if (!strings(k.interface.kinds)) fail(at, "kinds must be a list");
      // Two contracts may share a mode only with disjoint kinds.
      const key = `${pid}|${k.interface.mode}`;
      for (const kind of k.interface.kinds.length ? k.interface.kinds : ["*"]) {
        const owner = operations.get(`${key}|${kind}`);
        if (owner) fail(at, `${key} kind ${kind} already defined by ${owner}`);
        operations.set(`${key}|${kind}`, kid);
      }
    }
    if (k.verifiedCombinations !== undefined)
      for (const pair of k.verifiedCombinations) {
        if (implementationIds.get(pair.consumer)?.component !== k.consumer)
          fail(
            at,
            `combination consumer ${pair.consumer} is not ${k.consumer}`,
          );
        if (implementationIds.get(pair.provider)?.component !== k.provider)
          fail(
            at,
            `combination provider ${pair.provider} is not ${k.provider}`,
          );
      }
  }

  for (const [eid, e] of Object.entries(r.environments)) {
    const at = `environments.${eid}`;
    if (!plain(e) || !plain(e.stash) || !plain(e.enabledPluginAllowlist)) {
      fail(at, "stash and enabledPluginAllowlist required");
      continue;
    }
    if (!r.contracts[e.ownerContract])
      fail(at, `unknown ownerContract ${e.ownerContract}`);
    for (const [pid, spec] of Object.entries({
      ...e.enabledPluginAllowlist,
      ...e.requiredPlugins,
    }))
      if (
        !(
          typeof spec === "string" &&
          spec.startsWith("$contract:") &&
          r.contracts[spec.slice(10)]
        ) &&
        !(strings(spec) && spec.length)
      )
        fail(at, `plugin ${pid} needs a version list or $contract reference`);
    for (const [pid, spec] of Object.entries(e.requiredPlugins || {}))
      if (
        JSON.stringify(spec) !== JSON.stringify(e.enabledPluginAllowlist[pid])
      )
        fail(at, `required plugin ${pid} differs from its allowlist entry`);
  }
  if (packageVersion !== undefined && !VERSION.test(packageVersion))
    fail("package.json", "version invalid");
  return errors;
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

// Resolves "$package" and "$contract:<id>" references. Returns a new object.
export function resolveRegistry(raw, packageVersion) {
  const r = structuredClone(raw);
  const resolve = (spec) =>
    spec === "$package"
      ? packageVersion
      : typeof spec === "string" && spec.startsWith("$contract:")
        ? [...r.contracts[spec.slice(10)].approvedVersions]
        : Array.isArray(spec)
          ? spec.map(resolve)
          : spec;
  for (const c of Object.values(r.components)) c.version = resolve(c.version);
  for (const e of Object.values(r.environments)) {
    for (const key of ["enabledPluginAllowlist", "requiredPlugins"])
      for (const [pid, spec] of Object.entries(e[key] || {}))
        e[key][pid] = resolve(spec);
  }
  return r;
}

export function loadRegistry({
  path = REGISTRY_PATH,
  packagePath = new URL("package.json", ROOT),
} = {}) {
  let raw, pkg;
  try {
    raw = JSON.parse(fs.readFileSync(path, "utf8"));
    pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  } catch {
    throw Error("COMPATIBILITY_REGISTRY_UNREADABLE");
  }
  const errors = validateRegistry(raw, { packageVersion: pkg.version });
  if (errors.length) {
    const error = Error("COMPATIBILITY_REGISTRY_INVALID");
    error.details = errors;
    throw error;
  }
  return deepFreeze(resolveRegistry(raw, pkg.version));
}

export const REGISTRY = loadRegistry();
export const COMPANION_VERSION =
  REGISTRY.components["stash-ai-command-center"].version;

export function contract(id) {
  const k = REGISTRY.contracts[id];
  if (!k) throw Error("COMPATIBILITY_CONTRACT_UNKNOWN");
  return k;
}
// Exact approval. Unknown versions, and contracts without a version list,
// never become compatible.
export function accepts(id, version) {
  const list = contract(id).approvedVersions;
  return (
    Array.isArray(list) && typeof version === "string" && list.includes(version)
  );
}
export const approvedVersions = (id) => contract(id).approvedVersions;
export const baselineVersion = (id) => contract(id).baselineVersion;
export const operation = (id) => contract(id).interface;
export function environment(id) {
  const e = REGISTRY.environments[id];
  if (!e) throw Error("COMPATIBILITY_ENVIRONMENT_UNKNOWN");
  return e;
}
export function implementation(componentId, version) {
  return REGISTRY.components[componentId]?.implementations.find(
    (m) => m.version === version,
  );
}
