# Plugin family compatibility

`compatibility/registry.json` is the single record of which implementations
the Stash plugin family has verified, which versions the companion's runtime
gates accept, and what remains unresolved. It records evidence. A version is
accepted only if it is listed; an unknown version is rejected; nothing in the
registry describes what is installed on any machine.

## What the registry controls

Every runtime compatibility decision in the companion now reads the registry
through `service/compatibility.mjs`:

| Gate                            | Registry entry                                | Used by                                                                                 |
| ------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------- |
| Descriptor Review reads         | `auto-tagger.descriptor-review`               | `service/plugin-adapters.mjs`                                                           |
| Character reads                 | `auto-tagger.character-scenes`                | `service/plugin-adapters.mjs`                                                           |
| Variant family reads            | `variants.family-read`                        | `service/plugin-adapters.mjs`                                                           |
| Scene preference reads          | `preferences.scene-read`                      | `service/plugin-adapters.mjs`                                                           |
| Descriptor previews and applies | `auto-tagger.descriptor-transactions`         | `service/descriptor-transactions.mjs`                                                   |
| Tag classification for cleanup  | `auto-tagger.character-tags`                  | `service/tag-cleanup-adapter.mjs`, `service/tag-cleanup.mjs`                            |
| Cleanup installation audit      | environment `scene-tag-cleanup`               | `service/tag-cleanup-adapter.mjs` (inherited by global-tag and exact-character cleanup) |
| Startup write eligibility       | `companion.stash-graphql` (`startupRequires`) | `service/stash.mjs`                                                                     |
| Codex runtime pin               | `companion.codex-runtime`                     | `service/runtime.mjs`                                                                   |

Owner plugin IDs, operation modes, API versions and the envelope constants a
response must carry (for example `authority`, `maxScenes`) come from the same
entries. The registry is loaded and validated once at start. If it is missing
or invalid the companion refuses to start (`COMPATIBILITY_REGISTRY_UNREADABLE`
or `COMPATIBILITY_REGISTRY_INVALID`) instead of running with undefined gates.

Unchanged by this: live owner version and enabled checks before every owner
read and descriptor operation, owner envelope validation, bounded arguments and
responses, owner timeouts, approvals, journals and stale-state checks. A cached
capability discovery still never authorises an operation.

## Three kinds of version

- **Published source version**: what a repository's manifest declares at a
  commit. Recorded under each component's `published`, with the commit and the
  date it was observed.
- **Audited implementation version**: what was reviewed or executed. Recorded
  as `implementations`, each identified by file hashes, a fixture hash, a patch
  hash or, for older approvals, only an audit record.
- **Installed version**: what a particular Stash installation runs. Never
  stored in the registry. `npm run compatibility:check -- --installed <dir>`
  reports it as separate evidence.

The public Auto-Tagger release line (0.6.x) and the customized 0.9.x owner are
different implementations. The same is true of the published Variant Sets
0.5.22 and the approved 0.5.27.

## Statuses

| Status                 | Meaning                                                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verified-source`      | An executable contract test ran against this exact implementation, identified by hash, and passed.                                                                         |
| `verified-installed`   | Installation evidence matched a verified implementation by hash. Reported only, never stored.                                                                              |
| `unverified-installed` | An installed copy carries an approved version (or, for a contract with no version gate, is simply present), but its files match no verified implementation. Reported only. |
| `incompatible`         | Examined, and does not provide the contract.                                                                                                                               |
| `unavailable`          | Absent or disabled.                                                                                                                                                        |
| `unresolved`           | Approval rests on evidence that cannot be reproduced from any available source. Kept as recorded, not proven.                                                              |
| `standalone`           | A public surface no plugin consumes.                                                                                                                                       |

An `unresolved` contract may still be approved: its approvals were made on the
strength of earlier audits and are kept so the working Windows installation is
not broken. The matrix says so plainly. Approval is never widened to make a
report look healthier.

## Compatibility matrix (registry 2026-12-02.1)

### Contracts

| Contract                              | Consumer -> provider               | Dependency           | Approved provider versions                   | Executable evidence                                           | Status                                                                     |
| ------------------------------------- | ---------------------------------- | -------------------- | -------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `companion.stash-graphql`             | companion -> Stash native-audio    | required             | not version-gated; schema and startup fields | published schema at `fa4482f`                                 | verified-source                                                            |
| `auto-tagger.character-scenes`        | companion -> Auto-Tagger           | optional             | 0.9.21-0.9.28                                | owner fixtures 0.9.21, 0.9.22                                 | verified-source for 0.9.21-0.9.22; 0.9.23-0.9.28 approved on audit records |
| `auto-tagger.descriptor-transactions` | companion -> Auto-Tagger           | optional             | 0.9.20-0.9.28                                | owner fixture 0.9.20                                          | verified-source for 0.9.20; 0.9.21-0.9.28 approved on audit records        |
| `auto-tagger.descriptor-review`       | companion -> Auto-Tagger           | optional             | 0.9.20-0.9.28                                | none                                                          | unresolved                                                                 |
| `auto-tagger.character-tags`          | companion -> Auto-Tagger           | required for cleanup | 0.9.24-0.9.28                                | none                                                          | unresolved                                                                 |
| `variants.family-read`                | companion -> Variant Sets          | optional             | 0.5.27                                       | none                                                          | unresolved                                                                 |
| `preferences.scene-read`              | companion -> Scene Preferences     | optional             | 0.3.1                                        | none                                                          | unresolved                                                                 |
| `variants.session-queue`              | Variant Sets -> Session Queue      | optional             | not version-gated                            | Variant Sets 0.5.22 with Session Queue 1.8.5 (both published) | verified-source                                                            |
| `session-queue.scene-preferences`     | Session Queue -> Scene Preferences | optional             | not version-gated                            | none (no provider source)                                     | unresolved                                                                 |
| `slideshow.public-api`                | none -> Image Slideshow            | none                 | n/a                                          | n/a                                                           | standalone                                                                 |
| `android.stash-web-ui`                | Android app -> Stash web UI        | informational        | n/a                                          | none                                                          | unresolved                                                                 |
| `companion.codex-runtime`             | companion -> Codex App Server      | optional             | 0.163.0-alpha.11 (hash-pinned)               | runtime check only                                            | unresolved                                                                 |

### Published sources examined (2026-12-02)

| Repository                          | Commit    | Manifest version | Finding                                                 |
| ----------------------------------- | --------- | ---------------- | ------------------------------------------------------- |
| Stash-Auto-Tagger-Plugin            | `ee758fb` | 0.6.2            | No owner APIs; `incompatible` as an owner               |
| Stash-Nested-Scene-Variant-Plugin   | `20866c4` | 0.5.22           | No `ai_read_v1`; its Session Queue consumer is verified |
| Stash-Session-Scene-Queue           | `be82aab` | 1.8.5            | `StashSessionQueue.addMany` verified                    |
| stash-image-slideshow               | `d4bf22e` | 0.4.4            | `StashImageSlideshow` has no consumer                   |
| stash-native-audio                  | `fa4482f` | none             | Schema provides every field the companion uses          |
| Stash-Tailscale-web-UI-Android-app- | `268f668` | none             | Depends on web UI markup and routes, not an API         |

### Cleanup installation audit

Scene-tag, global-tag and exact-character cleanup may prepare or run only on
Stash `v0.31.1-native-audio.12 (navigation-lifecycle-v12)` with exactly the
plugin versions in `environments.scene-tag-cleanup`, no plugin hooks, and an
enabled Auto-Tagger approved for `auto-tagger.character-tags`. This is an
audit of the Windows deployment; most of its plugin versions are not
published. Status: unresolved.

## Running the checks

```bash
npm run compatibility:fetch          # optional, networked: pinned public sources
npm test                             # includes every contract test
npm run compatibility:check          # offline report
npm run compatibility:check -- --strict   # also fail if a verified contract's tests did not run
npm run compatibility:check -- --installed ~/.stash/plugins --stash-version "v0.31.1-native-audio.4 (audio-waveform-cache-v4)"
```

`compatibility:fetch` downloads only the files the registry pins, at their
pinned commits, from `raw.githubusercontent.com`, into the git-ignored
`.compat-providers/`, and keeps a file only if its SHA-256 matches. Without it,
the cross-plugin and schema tests are reported as skipped and listed under
"Tests not run", never as passed. CI fetches them and runs with `--strict`.

To test other copies, such as an installation's plugin folders, set
`STASH_COMPAT_PROVIDER_ROOTS` (or `compatibility/providers.local.json`,
`{"roots": [...]}`). A copy whose files match no registered implementation is
tested and reported as "unregistered": that is evidence about the copy, not a
new verified implementation. Installation folders are only read.

`compatibility:check` validates the registry, hashes every referenced fixture,
patch and fetched file, confirms each gate file loads the registry and that no
version, owner operation or Stash build is hard-coded elsewhere in the
service, confirms declared tests exist, runs the contract tests and attributes
each result to its contract, and reports installation evidence when supplied.

## Approving a new owner version or API

1. Obtain the exact owner source. Record it as an implementation: a published
   commit with file hashes, or a repository fixture with its hash.
2. Write or extend the executable contract test so it runs that
   implementation. A version string match is not evidence.
3. Add the version to the contract's `approvedVersions` (and, for cleanup, the
   environment allowlist if its version list is separate).
4. Run `npm test`, `npm run compatibility:check -- --strict` and review the
   diff of `compatibility/registry.json` like code.

A changed owner API is a new contract or a new `apiVersion`, never a silent
reinterpretation. If an owner update breaks an API, leave its version out of
`approvedVersions`; the companion keeps rejecting it and reports the owner as
incompatible, while unrelated native features keep working.

Removing a version from `auto-tagger.character-tags` also changes how existing
saved cleanup plans that recorded that owner version are presented (the
recurrence-prevention note). Frozen plan environments are never rewritten.

## Rolling back a registry change

The registry is an ordinary tracked file. Revert the commit, run the checks,
and restart the companion: the registry is read only at start. Saved
conversations, proposal and cleanup journals, and approval history are not
derived from or rewritten by the registry.

## Known gaps

- The customized Auto-Tagger 0.9.24 source, the base of every later owner
  patch, is not available, so no 0.9.23-0.9.28 owner can be rebuilt or
  executed. The integration patches are hashed, not applied.
- No implementation of `ai_read_v1` (Auto-Tagger Descriptor Review, Variant
  Sets) or of the Character `tags` kind exists in any reachable source.
- Scene Preferences has no repository.
- The owner's own generated-helper parity check (`build-ai-read.cjs --check`)
  could not be run: the helper is not available.
- The audited Stash build and most cleanup-audit plugin versions are not
  published.
