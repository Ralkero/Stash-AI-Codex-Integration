// Locates provider source for contract tests and the compatibility check.
// A provider implementation counts only when every file the registry lists
// for it is present and matches its SHA-256 exactly. Nothing here reads the
// network or any Stash installation unless a directory is named explicitly.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const CACHE = path.join(REPO_ROOT, ".compat-providers");
const LOCAL = path.join(REPO_ROOT, "compatibility", "providers.local.json");

export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
export function fileHash(file) {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return null;
  }
}

// Extra directories to search, from STASH_COMPAT_PROVIDER_ROOTS (path list)
// or compatibility/providers.local.json ({"roots": [...]}). Each root may hold
// the cache layout (<component>/<ref>/...) or plain plugin copies
// (<pluginId>/...). Never used unless configured.
export function extraRoots(env = process.env) {
  const roots = [];
  if (env.STASH_COMPAT_PROVIDER_ROOTS)
    roots.push(
      ...env.STASH_COMPAT_PROVIDER_ROOTS.split(path.delimiter).filter(Boolean),
    );
  try {
    const local = JSON.parse(fs.readFileSync(LOCAL, "utf8"));
    if (Array.isArray(local.roots))
      roots.push(...local.roots.filter((r) => typeof r === "string"));
  } catch {}
  return roots;
}

const matches = (dir, files) =>
  Object.entries(files).every(
    ([rel, digest]) => fileHash(path.join(dir, rel)) === digest,
  );

// Returns { dir, source } for a registered implementation, or null.
export function locate(
  registry,
  implementationId,
  { roots = extraRoots() } = {},
) {
  for (const [cid, component] of Object.entries(registry.components)) {
    const m = component.implementations.find((x) => x.id === implementationId);
    if (!m) continue;
    if (m.kind === "repo-fixture") {
      const file = path.join(REPO_ROOT, m.fixture);
      return fileHash(file) === m.sha256
        ? { dir: REPO_ROOT, file, source: "repository fixture" }
        : null;
    }
    if (!m.files) return null;
    const candidates = [path.join(CACHE, cid, m.ref)];
    for (const root of roots)
      candidates.push(
        path.join(root, cid, m.ref),
        path.join(root, component.pluginId || cid),
        root,
      );
    for (const dir of candidates)
      if (matches(dir, m.files))
        return {
          dir,
          source: dir.startsWith(CACHE) ? "fetched cache" : "configured root",
        };
    return null;
  }
  return null;
}

// Every file the registry names, for the fetch script.
export function fetchList(registry) {
  const list = [];
  for (const [cid, c] of Object.entries(registry.components))
    for (const m of c.implementations)
      if (m.kind === "published-source")
        for (const [rel, digest] of Object.entries(m.files))
          list.push({
            component: cid,
            repository: m.repository,
            ref: m.ref,
            path: rel,
            sha256: digest,
          });
  return list;
}

// Minimal YAML reader for a plugin manifest's top-level version line.
export function manifestVersion(dir, pluginId) {
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/\.ya?ml$/.test(name)) continue;
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    const version = /^version:\s*["']?([^"'\s#]+)/m.exec(text)?.[1];
    if (version) return { file: name, version };
  }
  void pluginId;
  return null;
}
