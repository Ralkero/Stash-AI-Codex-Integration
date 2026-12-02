import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

// The real installer, run against a temporary HOME with stand-in `systemctl`
// and `curl` commands. Nothing touches the real user's systemd configuration,
// Stash plugins or any service. The installer is a bash script for Linux, so
// these tests cannot run on Windows and are reported as skipped there.
const supported = process.platform !== "win32";
const skip = !supported && "The Linux installer is a bash script for Linux";
const installer = fileURLToPath(
  new URL("../linux/install.sh", import.meta.url),
);

async function sandbox() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-install-"));
  const home = path.join(root, "home"),
    bin = path.join(root, "bin"),
    log = path.join(root, "commands.log");
  await fs.mkdir(home);
  await fs.mkdir(bin);
  for (const name of ["systemctl", "curl"]) {
    await fs.writeFile(
      path.join(bin, name),
      `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n[ "${name}" = curl ] && echo '{"data":{"reloadPlugins":true}}'\nexit 0\n`,
      { mode: 0o755 },
    );
  }
  const paths = {
    app: path.join(home, ".local/share/stash-ai-command-center/app"),
    plugin: path.join(home, ".stash/plugins/stash-ai-command-center"),
    unitDir: path.join(home, ".config/systemd/user"),
    unit: path.join(
      home,
      ".config/systemd/user/stash-ai-command-center.service",
    ),
  };
  const run = () =>
    new Promise((resolve) => {
      const env = {
        ...process.env,
        HOME: home,
        PATH: bin + path.delimiter + process.env.PATH,
      };
      for (const name of [
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
        "STASH_PLUGINS_DIR",
        "STASH_GRAPHQL_URL",
      ])
        delete env[name];
      execFile(
        "bash",
        [installer],
        { env, timeout: 120000 },
        (error, stdout, stderr) =>
          resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
      );
    });
  const exists = (p) =>
    fs.lstat(p).then(
      () => true,
      () => false,
    );
  const commands = () => fs.readFile(log, "utf8").catch(() => "");
  return {
    root,
    home,
    paths,
    run,
    exists,
    commands,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

test(
  "clean installation creates the application, plugin and service unit",
  { skip },
  async () => {
    const s = await sandbox();
    try {
      const result = await s.run();
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Installed Stash AI/);
      const unit = await fs.readFile(s.paths.unit, "utf8");
      assert.match(unit, /^\[Unit\]/);
      assert.match(
        unit,
        new RegExp(
          `ExecStart=\\S+ ${s.paths.app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/service/main\\.mjs`,
        ),
      );
      assert.match(unit, /NoNewPrivileges=true/);
      assert.match(unit, /WantedBy=default\.target/);
      const stat = await fs.lstat(s.paths.unit);
      assert.ok(stat.isFile() && !stat.isSymbolicLink());
      assert.equal(stat.mode & 0o022, 0, "not writable by group or others");
      assert.ok(await s.exists(path.join(s.paths.app, "service/main.mjs")));
      assert.ok(await s.exists(path.join(s.paths.app, "linux/pair.sh")));
      assert.ok(await s.exists(path.join(s.paths.app, "node_modules/ws")));
      // The companion refuses to start without its compatibility registry.
      assert.ok(
        await s.exists(path.join(s.paths.app, "compatibility/registry.json")),
      );
      assert.ok(await s.exists(path.join(s.paths.plugin, "stash-ai.js")));
      assert.ok(
        await s.exists(path.join(s.paths.plugin, "assets/stash-ai.png")),
      );
      const commands = await s.commands();
      assert.match(commands, /systemctl --user daemon-reload/);
      assert.match(
        commands,
        /systemctl --user enable --now stash-ai-command-center\.service/,
      );
      // A second run now refuses, and changes nothing.
      const before = await fs.readFile(s.paths.unit);
      const again = await s.run();
      assert.notEqual(again.code, 0);
      assert.match(
        again.stderr,
        /Existing target requires an explicit backed-up update/,
      );
      assert.deepEqual(await fs.readFile(s.paths.unit), before);
    } finally {
      await s.cleanup();
    }
  },
);

test(
  "an existing service unit file is refused and left byte-for-byte unchanged",
  { skip },
  async () => {
    const s = await sandbox();
    try {
      await fs.mkdir(s.paths.unitDir, { recursive: true });
      const original = Buffer.from(
        "[Unit]\nDescription=my own unit\n\n[Service]\nExecStart=/bin/true\n\x00\xffraw\n",
        "latin1",
      );
      await fs.writeFile(s.paths.unit, original, { mode: 0o600 });
      const before = await fs.lstat(s.paths.unit);
      const result = await s.run();
      assert.notEqual(result.code, 0);
      assert.match(
        result.stderr,
        /Existing target requires an explicit backed-up update: .*stash-ai-command-center\.service/,
      );
      assert.deepEqual(await fs.readFile(s.paths.unit), original);
      const after = await fs.lstat(s.paths.unit);
      assert.equal(after.mtimeMs, before.mtimeMs);
      assert.equal(after.mode, before.mode);
      // Refused before any other destination was created or any command run.
      assert.equal(await s.exists(s.paths.app), false);
      assert.equal(await s.exists(path.dirname(s.paths.app)), false);
      assert.equal(await s.exists(s.paths.plugin), false);
      assert.equal(await s.exists(path.join(s.home, ".stash")), false);
      assert.deepEqual(await fs.readdir(s.paths.unitDir), [
        "stash-ai-command-center.service",
      ]);
      assert.equal(
        await s.commands(),
        "",
        "no systemctl or Stash reload was attempted",
      );
    } finally {
      await s.cleanup();
    }
  },
);

test(
  "a symbolic link at the service unit path is refused and its target is untouched",
  { skip },
  async () => {
    for (const dangling of [false, true]) {
      const s = await sandbox();
      try {
        await fs.mkdir(s.paths.unitDir, { recursive: true });
        const target = path.join(s.root, "elsewhere.service");
        if (!dangling) await fs.writeFile(target, "ORIGINAL TARGET CONTENT\n");
        await fs.symlink(target, s.paths.unit);
        const result = await s.run();
        assert.notEqual(
          result.code,
          0,
          dangling ? "dangling link" : "link to a file",
        );
        assert.match(
          result.stderr,
          /Existing target requires an explicit backed-up update/,
        );
        assert.ok(
          (await fs.lstat(s.paths.unit)).isSymbolicLink(),
          "the link itself is unchanged",
        );
        assert.equal(await fs.readlink(s.paths.unit), target);
        if (dangling)
          assert.equal(
            await s.exists(target),
            false,
            "nothing was created through the link",
          );
        else
          assert.equal(
            await fs.readFile(target, "utf8"),
            "ORIGINAL TARGET CONTENT\n",
          );
        assert.equal(await s.exists(s.paths.app), false);
        assert.equal(await s.exists(s.paths.plugin), false);
        assert.equal(await s.commands(), "");
      } finally {
        await s.cleanup();
      }
    }
  },
);

test(
  "existing application and plugin directories are still refused, with nothing else created",
  { skip },
  async () => {
    for (const key of ["app", "plugin"]) {
      const s = await sandbox();
      try {
        await fs.mkdir(s.paths[key], { recursive: true });
        await fs.writeFile(path.join(s.paths[key], "keep.txt"), "mine");
        const result = await s.run();
        assert.notEqual(result.code, 0);
        assert.match(
          result.stderr,
          /Existing target requires an explicit backed-up update/,
        );
        assert.equal(
          await fs.readFile(path.join(s.paths[key], "keep.txt"), "utf8"),
          "mine",
        );
        assert.deepEqual(await fs.readdir(s.paths[key]), ["keep.txt"]);
        assert.equal(
          await s.exists(s.paths[key === "app" ? "plugin" : "app"]),
          false,
        );
        assert.equal(await s.exists(s.paths.unit), false);
        assert.equal(await s.exists(s.paths.unitDir), false);
        assert.equal(await s.commands(), "");
      } finally {
        await s.cleanup();
      }
    }
  },
);

test(
  "the unit is created exclusively: a file appearing after the check is not replaced",
  { skip },
  async () => {
    // Reproduce the race deterministically: run the installer's own unit-writing
    // lines, with the same shell options, against a path that already exists.
    const source = await fs.readFile(installer, "utf8");
    const start = source.indexOf("set -o noclobber");
    const end = source.indexOf("set +o noclobber");
    assert.ok(start > 0 && end > start, "the unit is written under noclobber");
    const block = source.slice(start, end);
    assert.match(block, /cat > "\$unit" <<UNIT/);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-unit-"));
    try {
      for (const kind of ["file", "link"]) {
        const unit = path.join(dir, kind + ".service"),
          target = path.join(dir, kind + "-target");
        if (kind === "file") await fs.writeFile(unit, "RACED IN\n");
        else {
          await fs.writeFile(target, "LINK TARGET\n");
          await fs.symlink(target, unit);
        }
        const script = `set -euo pipefail\nunit=${JSON.stringify(unit)}\nnode_bin=/usr/bin/node\napp_root=/tmp/app\n${block}\necho REACHED\n`;
        const result = await new Promise((resolve) =>
          execFile("bash", ["-c", script], (error, stdout, stderr) =>
            resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
          ),
        );
        assert.notEqual(result.code, 0, kind);
        assert.doesNotMatch(
          result.stdout,
          /REACHED/,
          "the installer stops; it does not continue",
        );
        if (kind === "file")
          assert.equal(await fs.readFile(unit, "utf8"), "RACED IN\n");
        else assert.equal(await fs.readFile(target, "utf8"), "LINK TARGET\n");
      }
      // And the same lines do create the file when the path is free.
      const fresh = path.join(dir, "fresh.service");
      const script = `set -euo pipefail\nunit=${JSON.stringify(fresh)}\nnode_bin=/usr/bin/node\napp_root=/tmp/app\n${block}\n`;
      await new Promise((resolve, reject) =>
        execFile("bash", ["-c", script], (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      assert.match(
        await fs.readFile(fresh, "utf8"),
        /ExecStart=\/usr\/bin\/node \/tmp\/app\/service\/main\.mjs/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);
