// npm run compatibility:check [-- options]
//
// Offline verification of compatibility/registry.json and of the code and
// tests that depend on it. Needs no Stash, network, API key or credentials.
//
//   --no-run                 do not execute the contract tests
//   --installed <pluginsDir> also compare an installation's plugin folders
//                            (read-only) with the registry: installation
//                            evidence is reported, never written anywhere
//   --stash-version "<v> (<hash>)"  installation evidence for the Stash build
//   --strict                 fail when a verified-source contract's tests
//                            did not run (for CI with fetched providers)
//   --json                   machine-readable output
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  REGISTRY,
  validateRegistry,
  accepts,
} from "../service/compatibility.mjs";
import {
  REPO_ROOT,
  fileHash,
  locate,
  manifestVersion,
} from "./lib/compat-providers.mjs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const raw = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "compatibility/registry.json"), "utf8"),
);
const pkg = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
);
const problems = [];
const warnings = [];
const report = {
  revision: REGISTRY.revision,
  checks: {},
  contracts: {},
  installed: null,
};

// 1-3. Schema, well-formedness, duplicates and conflicts inside the registry.
const schemaErrors = validateRegistry(raw, { packageVersion: pkg.version });
problems.push(...schemaErrors);
report.checks.schema = schemaErrors.length ? "failed" : "passed";

// 4. Hashes of every referenced file that is available.
const hashes = { verified: 0, missing: [], mismatched: [] };
for (const [cid, c] of Object.entries(REGISTRY.components))
  for (const m of c.implementations) {
    for (const [file, key] of [
      [m.fixture, "fixture"],
      [m.patch, "patch"],
    ]) {
      if (!file) continue;
      const actual = fileHash(path.join(REPO_ROOT, file));
      if (actual === null) hashes.missing.push(`${m.id} ${key} ${file}`);
      else if (actual !== m.sha256) hashes.mismatched.push(`${m.id} ${file}`);
      else hashes.verified++;
    }
    if (m.kind === "published-source")
      if (locate(REGISTRY, m.id))
        hashes.verified += Object.keys(m.files).length;
    void cid;
  }
for (const item of hashes.missing)
  problems.push(`missing referenced file: ${item}`);
for (const item of hashes.mismatched)
  problems.push(`hash differs from registry: ${item}`);
report.checks.hashes = hashes;

// 5. Every runtime gate derives from the registry: each declared consumer file
// loads the registry and names its contract, and no owner version, owner
// operation or Stash build is hard-coded anywhere else in the service.
const gateProblems = [];
const fileText = (rel) => {
  try {
    return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
  } catch {
    return null;
  }
};
const named = (text, id) =>
  text.includes(`"${id}"`) ||
  Object.entries(REGISTRY.environments).some(
    ([eid, e]) => e.ownerContract === id && text.includes(`"${eid}"`),
  );
for (const [id, k] of Object.entries(REGISTRY.contracts))
  for (const rel of k.usedBy) {
    const text = fileText(rel);
    if (text === null) gateProblems.push(`${id}: usedBy ${rel} does not exist`);
    else if (!text.includes("./compatibility.mjs"))
      gateProblems.push(`${id}: ${rel} does not load the registry`);
    else if (!named(text, id))
      gateProblems.push(`${id}: ${rel} never names the contract`);
  }
for (const [id, e] of Object.entries(REGISTRY.environments))
  for (const rel of e.usedBy) {
    const text = fileText(rel);
    if (
      text === null ||
      !text.includes("./compatibility.mjs") ||
      !text.includes(`"${id}"`)
    )
      gateProblems.push(
        `environment ${id}: ${rel} does not load it from the registry`,
      );
  }
const serviceDir = path.join(REPO_ROOT, "service");
for (const name of fs.readdirSync(serviceDir)) {
  if (!name.endsWith(".mjs") || name === "compatibility.mjs") continue;
  const lines = fs
    .readFileSync(path.join(serviceDir, name), "utf8")
    .split("\n");
  for (const [i, line] of lines.entries()) {
    const version =
      /"v?\d+\.\d+\.\d+[^"]*"/.test(line) && !/127\.0\.0\.1/.test(line);
    const companionVersion =
      (name === "main.mjs" && /export const VERSION = "/.test(line)) ||
      (name === "runtime.mjs" &&
        /clientInfo: \{ name: "stash_ai_command_center", version: "/.test(
          line,
        ));
    if (version && !companionVersion)
      gateProblems.push(`service/${name}:${i + 1} hard-codes a version`);
    if (
      /"(ai_read_v1|character_identity_v1|descriptor_transaction_v1|preferences_get)"|native-audio\.|navigation-lifecycle/.test(
        line,
      )
    )
      gateProblems.push(
        `service/${name}:${i + 1} hard-codes an owner operation or Stash build`,
      );
  }
}
problems.push(...gateProblems);
report.checks.gates = gateProblems.length
  ? gateProblems
  : "all derived from the registry";

// 6. Declared contract tests exist and reference their contract.
for (const [id, k] of Object.entries(REGISTRY.contracts)) {
  const texts = k.validation.tests.map((t) => [t, fileText(t)]);
  for (const [t, text] of texts)
    if (text === null) problems.push(`${id}: test ${t} does not exist`);
  const referenced = texts.some(([, text]) => text?.includes(id));
  if (k.validation.tests.length && !referenced)
    (k.status === "verified-source" ? problems : warnings).push(
      `${id}: no listed test names the contract`,
    );
}

// 7-8. Run the contract tests and attribute every result to its contract.
const results = {};
if (!flag("--no-run")) {
  const files = [
    ...new Set(
      Object.values(REGISTRY.contracts).flatMap((k) => k.validation.tests),
    ),
  ].filter(
    (t) =>
      path.basename(t).startsWith("contract-") ||
      t.endsWith("compatibility-registry.test.mjs"),
  );
  const run = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", ...files],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  for (const line of run.stdout.split("\n")) {
    const m = /^(not ok|ok) \d+ - (.*?)(?: # (SKIP|TODO)\b(.*))?$/.exec(
      line.trim(),
    );
    if (!m) continue;
    const name = m[2];
    const outcome =
      m[3] === "SKIP" ? "skipped" : m[1] === "ok" ? "passed" : "failed";
    for (const id of Object.keys(REGISTRY.contracts))
      if (name.startsWith(id) || name.includes(` ${id} `)) {
        (results[id] ||= {
          passed: 0,
          failed: 0,
          skipped: 0,
          reasons: new Set(),
        })[outcome]++;
        if (outcome === "skipped") results[id].reasons.add((m[4] || "").trim());
      }
    for (const c of Object.values(REGISTRY.components))
      for (const impl of c.implementations)
        if (name.startsWith(impl.id)) {
          (results[`evidence:${impl.id}`] ||= {
            passed: 0,
            failed: 0,
            skipped: 0,
            reasons: new Set(),
          })[outcome]++;
          if (outcome === "skipped")
            results[`evidence:${impl.id}`].reasons.add((m[4] || "").trim());
        }
  }
  const totals = /# pass (\d+)[\s\S]*# fail (\d+)[\s\S]*# skipped (\d+)/.exec(
    run.stdout,
  );
  report.checks.contractTests = totals
    ? {
        files: files.length,
        passed: +totals[1],
        failed: +totals[2],
        skipped: +totals[3],
      }
    : { files: files.length, error: "test runner output not understood" };
  if (!totals || +totals[2] > 0) problems.push("contract tests failed");
} else report.checks.contractTests = "not run (--no-run)";

for (const [id, k] of Object.entries(REGISTRY.contracts)) {
  const r = results[id];
  const available = k.validation.implementations.filter((impl) =>
    locate(REGISTRY, impl),
  );
  const notRun = k.validation.implementations.filter(
    (impl) => !locate(REGISTRY, impl),
  );
  report.contracts[id] = {
    consumer: k.consumer,
    provider: k.provider,
    dependency: k.dependency,
    status: k.status,
    approvedVersions: k.approvedVersions,
    implementationsAvailable: available,
    implementationsNotPresent: notRun,
    tests: r
      ? { passed: r.passed, failed: r.failed, skipped: r.skipped }
      : null,
    reason: k.statusReason || null,
  };
  if (
    flag("--strict") &&
    k.status === "verified-source" &&
    (notRun.length || !r || r.skipped)
  )
    problems.push(
      `${id}: verified-source but its contract tests did not all run`,
    );
}

// Installation evidence, only when supplied. Read-only file inspection.
const installedDir = option("--installed");
if (installedDir) {
  const evidence = {
    pluginsDir: installedDir,
    components: {},
    cleanupEnvironment: null,
    stash: null,
  };
  const versions = {};
  for (const [cid, c] of Object.entries(REGISTRY.components)) {
    if (!c.pluginId || c.kind !== "stash-plugin") continue;
    const dir = path.join(installedDir, c.pluginId);
    const manifest = fs.existsSync(dir) ? manifestVersion(dir) : null;
    if (!manifest) {
      evidence.components[cid] = { state: "unavailable" };
      continue;
    }
    versions[c.pluginId] = manifest.version;
    const match = c.implementations.find(
      (m) =>
        m.status === "verified-source" &&
        m.files &&
        Object.entries(m.files).every(
          ([rel, d]) => fileHash(path.join(dir, rel)) === d,
        ),
    );
    const contracts = {};
    for (const [id, k] of Object.entries(REGISTRY.contracts)) {
      if (k.provider !== cid && k.consumer !== cid) continue;
      if (k.provider === cid && k.approvedVersions)
        contracts[id] = accepts(id, manifest.version)
          ? match && k.validation.implementations.includes(match.id)
            ? "verified-installed"
            : "unverified-installed"
          : "incompatible";
      else
        contracts[id] =
          match && k.validation.implementations.includes(match.id)
            ? "verified-installed"
            : "unverified-installed";
    }
    evidence.components[cid] = {
      version: manifest.version,
      matchesImplementation: match ? match.id : null,
      contracts,
    };
  }
  const stashVersion = option("--stash-version");
  if (stashVersion) {
    const m = /^(\S+)\s*\(([^)]+)\)/.exec(stashVersion.trim());
    evidence.stash = { version: m?.[1] ?? stashVersion, hash: m?.[2] ?? null };
  }
  for (const [eid, e] of Object.entries(REGISTRY.environments)) {
    const outside = [];
    for (const [pid, allowed] of Object.entries(e.enabledPluginAllowlist))
      if (versions[pid] !== undefined && !allowed.includes(versions[pid]))
        outside.push(
          `${pid} ${versions[pid]} (audited: ${allowed.join(", ")})`,
        );
    const unlisted = fs
      .readdirSync(installedDir, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() && manifestVersion(path.join(installedDir, d.name)),
      )
      .map((d) => d.name)
      .filter((pid) => !Object.hasOwn(e.enabledPluginAllowlist, pid));
    const stashOk = evidence.stash
      ? evidence.stash.version === e.stash.version &&
        evidence.stash.hash === e.stash.hash
      : null;
    evidence.cleanupEnvironment = {
      environment: eid,
      stash:
        stashOk === null
          ? "not supplied"
          : stashOk
            ? "matches"
            : `differs (audited ${e.stash.version} (${e.stash.hash}))`,
      pluginsOutsideAudit: outside,
      pluginFoldersNotInAudit: unlisted,
      note: "Folders found on disk, not their enabled state, which only Stash knows. A disabled plugin is ignored by the live gate.",
    };
  }
  report.installed = evidence;
}

report.problems = problems;
report.warnings = warnings;
if (flag("--json")) {
  for (const r of Object.values(results)) r.reasons = [...r.reasons];
  console.log(JSON.stringify(report, null, 2));
} else {
  const group = (status) =>
    Object.entries(report.contracts).filter(([, c]) => c.status === status);
  const line = (id, c) => {
    const tests = c.tests
      ? `tests ${c.tests.passed} passed, ${c.tests.failed} failed, ${c.tests.skipped} skipped`
      : "no tests ran";
    return `  ${id}  [${c.consumer ?? "-"} -> ${c.provider}, ${c.dependency}]  ${tests}`;
  };
  console.log(`Compatibility registry ${REGISTRY.revision}`);
  console.log(
    `  schema: ${report.checks.schema}; files hashed: ${hashes.verified}; gates: ${Array.isArray(report.checks.gates) ? report.checks.gates.length + " problem(s)" : report.checks.gates}`,
  );
  if (typeof report.checks.contractTests === "object")
    console.log(
      `  contract tests: ${report.checks.contractTests.passed} passed, ${report.checks.contractTests.failed} failed, ${report.checks.contractTests.skipped} skipped`,
    );
  else console.log(`  contract tests: ${report.checks.contractTests}`);
  console.log("\nVerified source compatibility");
  for (const [id, c] of group("verified-source"))
    console.log(
      line(id, c) +
        `  via ${c.implementationsAvailable.join(", ") || "none present"}`,
    );
  console.log("\nIncompatible");
  const incompatible = Object.values(REGISTRY.components).flatMap((c) =>
    c.implementations.filter((m) => m.status === "incompatible"),
  );
  for (const m of incompatible) console.log(`  ${m.id}: ${m.evidence}`);
  console.log(
    "\nUnresolved (approval or behaviour not reproducible from available source)",
  );
  for (const [id, c] of group("unresolved"))
    console.log(
      `  ${id}  approved: ${c.approvedVersions ? c.approvedVersions.join(", ") : "n/a"}\n    ${c.reason}`,
    );
  for (const [eid, e] of Object.entries(REGISTRY.environments))
    console.log(`  environment ${eid}\n    ${e.statusReason}`);
  console.log("\nStandalone surfaces");
  for (const [id] of group("standalone")) console.log(`  ${id}`);
  console.log("\nTests not run");
  const notRun = Object.entries(report.contracts).filter(
    ([, c]) =>
      c.implementationsNotPresent.length || (c.tests && c.tests.skipped),
  );
  if (!notRun.length) console.log("  none");
  for (const [id, c] of notRun)
    console.log(
      `  ${id}: provider source not present for ${c.implementationsNotPresent.join(", ") || "some cases"} (npm run compatibility:fetch)`,
    );
  for (const [key, r] of Object.entries(results))
    if (key.startsWith("evidence:") && r.skipped)
      console.log(`  ${key.slice(9)}: ${[...r.reasons].join("; ")}`);
  console.log("\nInstalled compatibility");
  if (!report.installed)
    console.log("  not assessed (no --installed evidence supplied)");
  else {
    for (const [cid, c] of Object.entries(report.installed.components)) {
      if (c.state === "unavailable") {
        console.log(`  ${cid}: not installed`);
        continue;
      }
      console.log(
        `  ${cid} ${c.version}${c.matchesImplementation ? ` (files match ${c.matchesImplementation})` : " (files match no verified implementation)"}`,
      );
      for (const [id, state] of Object.entries(c.contracts))
        console.log(`    ${id}: ${state}`);
    }
    const env = report.installed.cleanupEnvironment;
    if (env) {
      console.log(
        `  cleanup environment ${env.environment}: Stash ${env.stash}`,
      );
      for (const item of env.pluginsOutsideAudit)
        console.log(`    outside audit: ${item}`);
      if (env.pluginFoldersNotInAudit.length)
        console.log(
          `    folders not in audit: ${env.pluginFoldersNotInAudit.join(", ")}`,
        );
      console.log(`    ${env.note}`);
    }
  }
  for (const w of warnings) console.log(`\nwarning: ${w}`);
  console.log(
    problems.length
      ? `\nFAILED: ${problems.length} problem(s)\n  ${problems.join("\n  ")}`
      : "\nOK",
  );
}
process.exitCode = problems.length ? 1 : 0;
