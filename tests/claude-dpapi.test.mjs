import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ClaudeCredential } from "../service/claude-credential.mjs";
import { Store } from "../service/store.mjs";

// Real Windows DPAPI, real PowerShell helper, disposable key, temporary state.
// These cannot run anywhere else, so elsewhere they are reported as skipped
// rather than passed.
const windows = process.platform === "win32";
const KEY = "sk-ant-disposable-test-" + "0123456789abcdefABCDEF".repeat(2);
const helper = fileURLToPath(
  new URL("../windows/Configure-Claude.ps1", import.meta.url),
);
function configure(stateRoot, args, input = "") {
  return new Promise((resolve) => {
    const child = execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        helper,
        "-StateRoot",
        stateRoot,
        ...args,
      ],
      { windowsHide: true, timeout: 60000 },
      (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin.end(input);
  });
}
// Helper output for a failure message, with the key and any long hex removed.
const shown = (result) =>
  (result.stdout + "\n" + result.stderr)
    .split(KEY)
    .join("<key>")
    .replace(/[0-9a-fA-F]{24,}/g, "<hex>")
    .slice(0, 1500);
async function state() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-dpapi-"));
  // Unrelated companion state that configuration must never touch.
  const others = {
    "config.json": JSON.stringify({ schema: 1, port: 9998 }),
    "conversations.json": JSON.stringify([{ id: "legacy", title: "kept" }]),
    "proposals.json": JSON.stringify({ schema: 1, rows: [{ id: "p1" }] }),
    "providers.json": JSON.stringify({ schema: 1, defaultProvider: "claude" }),
  };
  for (const [name, text] of Object.entries(others))
    await fs.writeFile(path.join(dir, name), text);
  await fs.mkdir(path.join(dir, "claude-history"));
  await fs.writeFile(
    path.join(dir, "claude-history", "transcript.json"),
    '{"kept":true}',
  );
  others["claude-history/transcript.json"] = '{"kept":true}';
  const untouched = async () => {
    for (const [name, text] of Object.entries(others))
      assert.equal(await fs.readFile(path.join(dir, name), "utf8"), text, name);
  };
  return { dir, untouched, file: path.join(dir, "anthropic-credential.json") };
}

test(
  "DPAPI round trip: the helper's protected key is recovered exactly by the companion",
  { skip: !windows && "Windows DPAPI is only available on Windows" },
  async () => {
    const { dir, untouched, file } = await state();
    const stored = await configure(dir, ["-FromStandardInput"], KEY + "\r\n");
    assert.equal(stored.code, 0, shown(stored));
    const output = stored.stdout + stored.stderr;
    assert.ok(!output.includes(KEY), "the key is never printed");
    const record = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(Object.keys(record).sort(), [
      "protection",
      "schema",
      "value",
    ]);
    assert.equal(record.protection, "dpapi");
    assert.match(record.value, /^[0-9a-f]{32,8192}$/);
    assert.ok(
      !record.value.includes(KEY) && !JSON.stringify(record).includes(KEY),
    );
    assert.ok(
      !output.includes(record.value),
      "the encrypted blob is never printed",
    );
    assert.notEqual((await fs.readFile(file))[0], 0xef, "no byte-order mark");
    // The real unprotect path, same Windows user.
    const credential = new ClaudeCredential(new Store(dir));
    assert.equal(await credential.configured(), true);
    assert.ok(
      (await credential.load()) === KEY,
      "recovered value matches exactly",
    );
    await untouched();

    // Replacing the key changes only the credential file.
    const second = KEY.split("").reverse().join("");
    assert.equal(
      (await configure(dir, ["-FromStandardInput"], second + "\n")).code,
      0,
    );
    assert.ok((await credential.load()) === second);
    await untouched();
    assert.deepEqual(
      (await fs.readdir(dir)).filter((n) => n.endsWith(".tmp")),
      [],
      "no temporary file is left behind",
    );

    // Status reports presence without revealing anything.
    const status = await configure(dir, ["-Status"]);
    assert.equal(status.code, 0);
    assert.match(status.stdout, /A Claude API key is stored/);
    assert.ok(!status.stdout.includes(second));

    // Removing the key removes nothing else.
    assert.equal((await configure(dir, ["-Remove"])).code, 0);
    await assert.rejects(fs.stat(file));
    assert.equal(await credential.configured(), false);
    await assert.rejects(credential.load(), /CLAUDE_NOT_CONFIGURED/);
    await untouched();
    await fs.rm(dir, { recursive: true, force: true });
  },
);

test(
  "DPAPI: damaged, foreign or malformed protected records fail closed",
  { skip: !windows && "Windows DPAPI is only available on Windows" },
  async () => {
    const { dir, file } = await state();
    assert.equal(
      (await configure(dir, ["-FromStandardInput"], KEY + "\n")).code,
      0,
    );
    const good = JSON.parse(await fs.readFile(file, "utf8"));
    const credential = new ClaudeCredential(new Store(dir));
    assert.ok((await credential.load()) === KEY);
    const write = (value) =>
      fs.writeFile(file, JSON.stringify({ ...good, value }));
    const flipped = (index) =>
      good.value.slice(0, index) +
      (good.value[index] === "0" ? "1" : "0") +
      good.value.slice(index + 1);
    // A blob DPAPI cannot open for this account stands in for one made by
    // another account or computer: it must be an error, never a wrong key.
    for (const value of [
      flipped(good.value.length - 5),
      flipped(Math.floor(good.value.length / 2)),
      good.value.slice(0, good.value.length - 16),
      "ab".repeat(120),
      "not-hex-at-all",
      "",
    ]) {
      await write(value);
      await assert.rejects(credential.load(), (error) => {
        assert.equal(error.message, "CLAUDE_CREDENTIAL_UNREADABLE");
        return !String(error.stack).includes(KEY);
      });
    }
    // An unusable key is refused before anything is written.
    await fs.rm(file);
    const refused = await configure(dir, ["-FromStandardInput"], "short\n");
    assert.notEqual(refused.code, 0);
    await assert.rejects(fs.stat(file));
    const empty = await configure(dir, ["-FromStandardInput"], "");
    assert.notEqual(empty.code, 0);
    await assert.rejects(fs.stat(file));
    await fs.rm(dir, { recursive: true, force: true });
  },
);

test("a DPAPI record is never readable off Windows, and plaintext is never written on Windows", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-dpapi-"));
  await fs.writeFile(
    path.join(dir, "anthropic-credential.json"),
    JSON.stringify({ schema: 1, protection: "dpapi", value: "ab".repeat(120) }),
  );
  await assert.rejects(
    new ClaudeCredential(new Store(dir), { platform: "linux" }).load(),
    /CLAUDE_CREDENTIAL_UNREADABLE/,
  );
  const script = await fs.readFile(helper, "utf8");
  assert.match(script, /"protection":"dpapi"/);
  assert.match(script, /ProtectedData\]::Protect\(/);
  assert.match(script, /DataProtectionScope\]::CurrentUser/);
  assert.doesNotMatch(
    script,
    /"protection":"plain"|-AsPlainText|Write-Output \$(secure|value|bytes)/,
  );
  const node = await fs.readFile(
    new URL("../scripts/configure-claude.mjs", import.meta.url),
    "utf8",
  );
  assert.match(
    node,
    /process\.platform === "win32"[\s\S]{0,120}process\.exit\(1\)/,
  );
  await fs.rm(dir, { recursive: true, force: true });
});
