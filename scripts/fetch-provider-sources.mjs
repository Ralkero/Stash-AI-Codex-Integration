// Downloads exactly the provider files the compatibility registry pins, at
// their pinned commits, from raw.githubusercontent.com, and keeps a file only
// if its SHA-256 matches the registry. Opt-in and the only networked step:
//   npm run compatibility:fetch
// Writes to .compat-providers/<component>/<commit>/<path> (git-ignored).
import fs from "node:fs";
import path from "node:path";
import { REGISTRY } from "../service/compatibility.mjs";
import { CACHE, fetchList, sha256 } from "./lib/compat-providers.mjs";

let ok = 0,
  failed = 0;
for (const item of fetchList(REGISTRY)) {
  const target = path.join(CACHE, item.component, item.ref, item.path);
  if (
    fs.existsSync(target) &&
    sha256(fs.readFileSync(target)) === item.sha256
  ) {
    ok++;
    continue;
  }
  const url = `https://raw.githubusercontent.com/${item.repository}/${item.ref}/${item.path}`;
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== item.sha256)
      throw Error("hash does not match the registry");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    ok++;
    console.log(`fetched  ${item.component}/${item.path}`);
  } catch (error) {
    failed++;
    console.error(`FAILED   ${item.component}/${item.path}: ${error.message}`);
  }
}
console.log(
  `${ok} verified, ${failed} failed. Cache: ${path.relative(process.cwd(), CACHE) || CACHE}`,
);
process.exitCode = failed ? 1 : 0;
