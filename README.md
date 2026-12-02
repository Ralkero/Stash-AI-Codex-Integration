# Stash AI Command Center

Stash AI is a local companion and Stash UI plugin that connects a customized
Stash installation to an AI provider: Anthropic Claude through the Messages API
(the default once an API key is configured) or the signed-in Codex desktop
runtime. Both use the same tools, limits and approval rules. It provides a native
chat-first interface for read-only library exploration, rich scene results,
guided review, and narrowly bounded metadata proposals that require explicit
approval in Stash before any write.

Current tracked release: **0.13.2**.

[Exact-Manifest Character Tag Cleanup](docs/EXACT-CHARACTER-CLEANUP.md) adds a
separate UI-only, single-approval removal workflow with immutable scope,
bounded verified execution, durable journals and explicit pause/resume.
Deployment and plan preparation do not approve or execute cleanup.

Audited owner integration: [Scene Auto-Tagger 0.9.26 verified identity registry](docs/identity-registry-0.9.26.md). This expands source-backed identity records without changing existing scene tags or approval rules.

> This repository tracks a customized, installation-specific project. It is not
> an official Stash, OpenAI or Anthropic product. Review the compatibility checks before
> using it with a different Stash build or plugin ecosystem.

## Privacy and safety

- Video frames and media files stay local. Chat text and the scene metadata a
  conversation's tools read are sent to that conversation's AI provider
  (Anthropic for Claude, OpenAI through the Codex runtime for Codex) and to no
  one else.
- No analytics, telemetry, cloud relay, or third-party metadata service is used.
- The Anthropic API key stays in the companion. The browser never receives it.
- The browser connects only to the loopback companion.
- Pairing uses a short-lived one-use code and stores only token hashes in the
  companion state.
- Model tools cannot approve their own changes. Metadata writes use immutable
  previews and explicit authenticated UI approval.
- Runtime state, credentials, private conversations, production manifests,
  database backups, library screenshots, and validation evidence are excluded
  from this public repository.

Read [SECURITY.md](SECURITY.md) and [ARCHITECTURE.md](ARCHITECTURE.md) before
deployment.

## Requirements

- Windows, or Linux with a systemd user session (Claude only on Linux)
- Node.js 22 or newer
- Stash `v0.31.1-native-audio.12` with hash `navigation-lifecycle-v12`
- At least one AI provider:
  - an Anthropic API key for Claude (no other software needed), or
  - the Codex desktop app with an authenticated local App Server runtime
- The plugin versions in the `scene-tag-cleanup` environment of
  [`compatibility/registry.json`](compatibility/registry.json) for guarded
  bulk-maintenance features (see [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md))

Compatibility checks fail closed when the tested Stash or owner-plugin contract
does not match. The ordinary read-only chat surface remains separate from guarded
cleanup workflows.

## Fresh installation

```powershell
git clone https://github.com/Ralkero/Stash-AI-Codex-Integration.git
Set-Location Stash-AI-Codex-Integration
npm ci
npm test
npm run check
.\windows\Install.ps1 -EnableStartup
```

The installer intentionally refuses to overwrite an existing installation. Back
up and validate an existing deployment before updating it.

After installation:

1. Run `%LOCALAPPDATA%\StashAICommandCenter\app\windows\Pair.ps1`.
2. Open `/plugins/stash-ai` in Stash.
3. Enter the one-use pairing code within 15 minutes.

The companion listens on `127.0.0.1:9998`; Stash remains responsible for its own
native playback, library database, and media files.

## Linux installation

Linux runs the companion as a systemd user service. Codex is Windows-only, so
on Linux the Codex provider reports unavailable and Claude is the provider.

```bash
git clone https://github.com/Ralkero/Stash-AI-Codex-Integration.git
cd Stash-AI-Codex-Integration
npm ci
npm test
./linux/install.sh
```

The installer copies the companion to
`~/.local/share/stash-ai-command-center/app`, the plugin to
`~/.stash/plugins/stash-ai-command-center`, and enables the
`stash-ai-command-center` user service. It refuses to overwrite an existing
installation: if the application folder, the plugin folder or the service unit
file (`~/.config/systemd/user/stash-ai-command-center.service`, including a
symbolic link at that path) already exists, it stops before creating anything.
Move or remove the existing item yourself; the installer never does. Set `STASH_PLUGINS_DIR` or `STASH_GRAPHQL_URL` if yours differ.

Then, from `~/.local/share/stash-ai-command-center/app/linux`:

1. `./pair.sh` prints a one-use pairing code. Enter it at `/plugins/stash-ai`.
2. `./configure-claude.sh` stores the Anthropic API key from a hidden prompt
   (`--remove` deletes it). Then choose **Refresh models** in Advanced View.

State lives in `~/.local/state/stash-ai-command-center` (or `$XDG_STATE_HOME`).
There is no DPAPI on Linux: the key is stored unencrypted in that folder, which
is readable only by your user. Anything running as your user can read it.

Useful commands: `systemctl --user status stash-ai-command-center`,
`journalctl --user -u stash-ai-command-center`.

## Using Claude

1. Run `%LOCALAPPDATA%\StashAICommandCenter\app\windows\Configure-Claude.ps1`
   and paste an Anthropic API key at the hidden prompt. `-Remove` deletes the
   stored key; `-Status` reports whether one is stored. Running it again
   replaces the key.
2. In Stash AI, open **Advanced View** and choose **Refresh models**. The
   companion verifies the key by listing the models your account can use.
3. Pick a Claude model. New conversations now use Claude; Codex stays selectable
   under **New conversations use**.

The key is encrypted with Windows DPAPI for your Windows account and stored in
the companion's restricted state folder. A copied or restored file cannot be
decrypted by another account or on another computer: run the helper again
there. The key is never typed into the Stash page.

How the two providers differ:

|                          | Claude                                               | Codex                        |
| ------------------------ | ---------------------------------------------------- | ---------------------------- |
| Connection               | Anthropic Messages API (`https://api.anthropic.com`) | Local `codex.exe app-server` |
| Sign-in                  | API key via `Configure-Claude.ps1`                   | Codex desktop login          |
| Models                   | Discovered from your account, selectable             | Runtime default              |
| Conversation history     | Saved by the companion in `claude-history\`          | Owned by the Codex runtime   |
| Needs the other provider | No                                                   | No                           |

If a Claude request is interrupted or fails part-way, Stash AI never repeats a
tool call on its own. The conversation shows the request as interrupted or
failed, and Claude is told which calls completed, which were not attempted and
which have an uncertain outcome. An uncertain operation may or may not have
taken effect: check its real status (the proposal, audit or cleanup card, or
ask Claude to read it) before doing anything again. See
[ARCHITECTURE.md](ARCHITECTURE.md) for the exact states.

Conversations are never shortened or summarized automatically. If one reaches
the model's context limit or its saved-history limit, you get an explicit error
and can start a new conversation.

To test Claude against your own Anthropic account, follow
[docs/CLAUDE-MANUAL-VALIDATION.md](docs/CLAUDE-MANUAL-VALIDATION.md).

A conversation keeps the provider and model it was created with. If its
provider fails, the error is shown for that conversation; Stash AI never
switches a conversation, or a new chat, to the other provider on its own.

## Updating an existing installation

The installer refuses to overwrite. To update to 0.13.2:

1. Run `%LOCALAPPDATA%\StashAICommandCenter\app\windows\Stop.ps1`.
2. Back up, then move aside, `%LOCALAPPDATA%\StashAICommandCenter\app` and
   `%USERPROFILE%\.stash\plugins\stash-ai-command-center`. Leave the rest of
   `%LOCALAPPDATA%\StashAICommandCenter` in place: it holds your pairing,
   conversations, proposals and journals.
3. From the updated repository run `npm ci`, `npm test`, `npm run check`, then
   `.\windows\Install.ps1` (add `-EnableStartup` if you use it).
4. Optionally run `Configure-Claude.ps1` as above.

Existing Codex conversations, their storage origins and tool catalogs are not
rewritten by the update.

## Plugin compatibility

Which plugin, Stash and runtime versions the companion accepts, and what each
acceptance rests on, is recorded in one place:
[`compatibility/registry.json`](compatibility/registry.json), explained with a
matrix in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md). Run
`npm run compatibility:check` for the current report, or add
`-- --installed ~/.stash/plugins` to compare an installation.

## Performance diagnostics

Advanced View has a **Performance diagnostics** section. Choose **Refresh
diagnostics** to see how many requests the companion has made to Stash since it
started, with average, p95 and maximum times per kind of request. It records
counts and timings only, never query text or library data, and it never
refreshes on its own. `npm run bench` runs the fixture benchmark described in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Development

```powershell
npm ci
npm test
npm run check
```

The project has no frontend build step. The UI reuses Stash's React runtime,
theme classes, and plugin API. The only runtime npm dependency is `ws`.

Repository layout:

- `plugin/` — Stash UI, toolbar entry, rich results, approval cards, and styles.
- `service/` — loopback companion, provider router, Claude and Codex runtimes,
  bounded Stash adapters, policy, persistence, and approval state machines.
- `windows/` — installation, startup, pairing, Claude key, and stop helpers.
- `tests/` — isolated unit, contract, lifecycle, security, and UI fixtures.
- `scripts/` — reusable syntax, pairing, runtime, isolation, and security checks.
- `ARCHITECTURE.md`, `SECURITY.md`, and the focused contract documents — design
  and maintenance reference.

## Important boundaries

- This repository does not include Stash databases, source media, thumbnails,
  private Codex homes, service state, or production approval journals.
- Scene Auto-Tagger is a separately owned plugin and is not bundled here.
- Bulk cleanup is restricted to tested owner/native contracts and explicit exact
  manifests. Unknown classification is never automatic deletion evidence.
- Global Tag recovery is an operator-specific procedure. Private backup paths,
  hashes, and production manifests belong outside source control.

## License

No open-source license has been granted yet. The repository is public for source
tracking and review; normal copyright protections apply unless a license is added.
