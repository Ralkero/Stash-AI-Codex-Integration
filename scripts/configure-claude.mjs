// Non-Windows equivalent of windows/Configure-Claude.ps1 for development and
// test hosts. Windows installations should use the PowerShell helper, which
// protects the key with DPAPI. Here the key relies on the 0700 state directory.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { Store } from "../service/store.mjs";
import { CREDENTIAL_FILE } from "../service/claude-credential.mjs";

const stateDir = path.join(
  process.env.LOCALAPPDATA || os.homedir(),
  "StashAICommandCenter",
);
const file = path.join(stateDir, CREDENTIAL_FILE);
if (process.argv.includes("--remove")) {
  await fs.rm(file, { force: true });
  console.log("Removed the stored Claude API key, if one existed.");
  process.exit(0);
}
if (process.platform === "win32") {
  console.error("On Windows, run windows\\Configure-Claude.ps1 instead.");
  process.exit(1);
}
if (!process.stdin.isTTY) {
  console.error("Run this in an interactive terminal. Nothing was changed.");
  process.exit(1);
}
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: true,
});
rl._writeToOutput = () => {}; // no echo
process.stdout.write("Paste your Anthropic API key (input is hidden): ");
const key = (await new Promise((resolve) => rl.question("", resolve))).trim();
rl.close();
process.stdout.write("\n");
if (!/^[\x21-\x7e]{20,512}$/.test(key)) {
  console.error("That does not look like an API key. Nothing was changed.");
  process.exit(1);
}
const store = new Store(stateDir);
await store.init();
await store.write(CREDENTIAL_FILE, {
  schema: 1,
  protection: "plain",
  value: key,
});
console.log(
  "Stored the Claude API key. Use Refresh models in Stash AI (Advanced View) to verify it.",
);
