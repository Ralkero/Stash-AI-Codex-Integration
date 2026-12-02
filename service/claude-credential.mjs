import { execFile } from "node:child_process";

// The Anthropic API key lives only in the companion's restricted state
// directory and is read into memory for the duration of one operation.
// It is never logged, returned to the browser, or placed on a command line.
export const CREDENTIAL_FILE = "anthropic-credential.json";
const KEY = /^[\x21-\x7e]{20,512}$/;

// Windows DPAPI (current user) through .NET in the built-in PowerShell. Only
// the ciphertext is sent on stdin; the plaintext returns on a private pipe.
// PSModulePath is not inherited: a value set by PowerShell 7 stops Windows
// PowerShell 5.1 from loading its own modules.
function dpapiUnprotect(value) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const name of Object.keys(env))
      if (name.toLowerCase() === "psmodulepath") delete env[name];
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "-"],
      { windowsHide: true, timeout: 15000, maxBuffer: 4096, env },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.end(
      [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -AssemblyName System.Security",
        `$hex = '${value}'`,
        "$bytes = New-Object byte[] ($hex.Length / 2)",
        "for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16) }",
        "$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([Text.Encoding]::Unicode.GetString($plain))",
        "",
        "",
      ].join("\n"),
    );
  });
}

export class ClaudeCredential {
  constructor(
    store,
    { platform = process.platform, unprotect = dpapiUnprotect } = {},
  ) {
    Object.assign(this, { store, platform, unprotect });
  }
  async record() {
    let data;
    try {
      data = await this.store.read(CREDENTIAL_FILE, null);
    } catch {
      throw Error("CLAUDE_CREDENTIAL_UNREADABLE");
    }
    if (data === null) return null;
    if (
      !data ||
      typeof data !== "object" ||
      data.schema !== 1 ||
      !["dpapi", "plain"].includes(data.protection) ||
      typeof data.value !== "string" ||
      Object.keys(data).some(
        (k) => !["schema", "protection", "value"].includes(k),
      )
    )
      throw Error("CLAUDE_CREDENTIAL_UNREADABLE");
    return data;
  }
  async configured() {
    return (await this.record()) !== null;
  }
  async load() {
    const data = await this.record();
    if (!data) throw Error("CLAUDE_NOT_CONFIGURED");
    let key;
    if (data.protection === "dpapi") {
      // A DPAPI blob is bound to the Windows account that created it.
      if (
        this.platform !== "win32" ||
        !/^([0-9a-fA-F]{2}){16,4096}$/.test(data.value)
      )
        throw Error("CLAUDE_CREDENTIAL_UNREADABLE");
      try {
        key = await this.unprotect(data.value);
      } catch {
        throw Error("CLAUDE_CREDENTIAL_UNREADABLE");
      }
    } else key = data.value;
    if (typeof key !== "string" || !KEY.test(key))
      throw Error("CLAUDE_CREDENTIAL_UNREADABLE");
    return key;
  }
}
