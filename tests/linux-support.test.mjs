import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stateDir } from "../service/state-dir.mjs";

const read = (name) =>
  fs.readFile(new URL("../" + name, import.meta.url), "utf8");

test("state directory: Windows is unchanged, other systems follow XDG", () => {
  assert.equal(
    stateDir({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32"),
    path.join("C:\\Users\\me\\AppData\\Local", "StashAICommandCenter"),
  );
  assert.equal(
    stateDir({}, "win32"),
    path.join(os.homedir(), "StashAICommandCenter"),
  );
  assert.equal(
    stateDir({}, "linux"),
    path.join(os.homedir(), ".local", "state", "stash-ai-command-center"),
  );
  assert.equal(
    stateDir({ XDG_STATE_HOME: "/var/state" }, "linux"),
    path.join("/var/state", "stash-ai-command-center"),
  );
});

test("every entry point resolves the same state directory", async () => {
  for (const file of [
    "service/main.mjs",
    "scripts/pairing.mjs",
    "scripts/configure-claude.mjs",
  ]) {
    const source = await read(file);
    assert.match(source, /state-dir\.mjs/, file);
    assert.doesNotMatch(source, /process\.env\.LOCALAPPDATA/, file);
  }
});

test("Linux helpers refuse to overwrite and never take a secret as an argument", async () => {
  const install = await read("linux/install.sh");
  assert.match(install, /set -euo pipefail/);
  assert.match(
    install,
    /Existing target requires an explicit backed-up update/,
  );
  assert.match(install, /cmp -s/, "plugin copy is verified");
  assert.match(install, /systemctl --user enable --now/);
  assert.doesNotMatch(install, /sudo|chmod 777|curl[^\n]*\|\s*(ba)?sh/);
  const configure = await read("linux/configure-claude.sh");
  assert.match(configure, /configure-claude\.mjs" "\$@"/);
  const helper = await read("scripts/configure-claude.mjs");
  assert.match(helper, /process\.stdin\.isTTY/);
  // The key variable is never printed or interpolated into output.
  assert.doesNotMatch(helper, /console\.\w+\(\s*key\b|\$\{key\}|\+\s*key\b/);
  const pair = await read("linux/pair.sh");
  assert.match(
    pair,
    /stop stash-ai-command-center[\s\S]*pairing\.mjs[\s\S]*start stash-ai-command-center/,
  );
});
