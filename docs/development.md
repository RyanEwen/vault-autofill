# Developing Bitwarden for VS Code (unofficial)

Agent instructions, including conventions and gotchas, are in [AGENTS.md](../AGENTS.md).

## Architecture

Four processes take part in every fill or passkey:

- **The extension host** (`src/extension.ts`) owns the vault, the pickers and every decision.
- **The Bitwarden CLI** (`bw`, spawned per command by `src/vault/bw-cli.ts`; unless the user sets `vaultAutofill.cliPath`, it is Bitwarden's official standalone build, downloaded on first use by `src/vault/cli-installer.ts`) does all cryptography and server traffic. The extension gives it a private data folder (`BITWARDENCLI_APPDATA_DIR` under the extension's global storage), passes secrets only through the environment and standard input, and runs one command at a time.
- **The integrated browser**, reached through VS Code's proposed `browser` API: one CDP session per tab (`src/browser/browser-bridge.ts`), and one `PageAgent` per page that tracks frames and JavaScript contexts from browser events (`src/browser/page-agent.ts`).
- **Two scripts in each page:** the fill script (`src/page/autofill-world.ts`) in an isolated world the page cannot reach, and the passkey script (`src/page/passkey-shim.ts`) in the page's main world, replacing `navigator.credentials`.

| Area                                                        | Files                                                                  |
| ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| Vault access, lock state, sync, whole-item writes           | `src/vault/vault.ts`, `src/vault/bw-cli.ts`, `src/vault/vault-item.ts` |
| Status bar, sign-in, unlock, master-password checks, timers | `src/vault/vault-controller.ts`, `src/ui/pick.ts`                      |
| Which saved logins match a page                             | `src/vault/uri-matching.ts`                                            |
| Filling logins and codes                                    | `src/autofill/autofill-controller.ts`, `src/page/autofill-world.ts`    |
| Passkeys: authenticator, ceremonies, checks                 | `src/passkeys/*`                                                       |

### Page protocol

Pages talk to the extension through two CDP bindings; the names are in `src/page/page-protocol.ts`.

- **Fill requests:** the fill script calls its binding (isolated world only) with `{ kind: 'open', field: 'login' | 'totp' }` after a trusted click. The extension answers by calling the script's `fill(values)` in that same document, addressed by its context's `uniqueId`, which a later document in the frame never shares.
- **Passkey requests:** the passkey script sends `create`, `get` and `abort` messages (`src/passkeys/ceremony-messages.ts`), checked field by field by `src/passkeys/ceremony-validation.ts`. Answers go back through a resolver global in the same document, again by `uniqueId`. A ceremony is cancelled when that document goes away.

The origin of every request comes from the browser's frame records, never from the message.

## The Bitwarden CLI pin

`src/vault/cli-installer.ts` pins one CLI release and, for each platform, the file name and SHA-256 that GitHub publishes for Bitwarden's "oss" build (GPL code only). The extension refuses a download that does not match. To move to a newer CLI, run `node scripts/update-cli-pin.mjs` (or pass a version), then `npm run format` and `npm run validate`, and test sign-in, a fill and a passkey before releasing.

## Requirements

- Node 24.22.3 and npm 11.19.1 (`.nvmrc`; `engine-strict` is on).
- VS Code 1.148 or later to run the extension, with its id in `enable-proposed-api` (see the README).
- Docker, only for `npm run test:browser`.

## Commands

| Command                         | What it proves                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run validate`              | Formatting, lint, types, icons, unit tests (including passkeys verified by an independent WebAuthn library) and the build. This is the gate CI runs. |
| `npm test`                      | The unit tests (`*.test.ts` beside the code, found by `scripts/run-tests.mjs`).                                                                      |
| `npm run build`                 | Writes `dist/`: the extension, the two page scripts and `THIRD-PARTY-NOTICES.txt`.                                                                   |
| `npm run package`               | A production build packaged as `.artifacts/packages/<version>/vault-autofill-<version>.vsix`, with a `CHANGELOG.md` assembled from `release-notes/`. |
| `npm run icons` / `check:icons` | Writes `assets/generated/` from `assets/brand/icon.svg`, or fails when they differ.                                                                  |
| `npm run test:browser`          | End to end: real headless Chromium in Docker, the real page scripts and controllers, and the real Bitwarden CLI. Never part of `validate` or CI.     |

### The browser test

`npm run test:browser` creates and edits vault items, so point it only at a throwaway account. It needs a self-hosted Vaultwarden (for example the `vaultwarden/server` image with `I_REALLY_WANT_VOLATILE_STORAGE=true` and HTTPS) and environment variables:

- `BROWSER_CHECK_BW`: a launcher for `bw`, signed in to the throwaway account and locked.
- `BROWSER_CHECK_PASSWORD`: that account's master password.
- `BROWSER_CHECK_FRESH_BW` (optional): a second launcher with its own data folder, to read results back from the server.

What it does not prove: VS Code's own browser plumbing, and Bitwarden's apps reading passkeys created here. Check those by hand before a release that touches them.

## Running it in VS Code

Build, then install the package with **Extensions: Install from VSIX...**, or run `code --install-extension <vsix>`. In a WSL window, install it on the WSL side. Logs are in the **Bitwarden** output channel; they never contain secrets, but read them before attaching one to an issue.

## Releasing

Releases follow the `release` skill in `.agents/skills/release/SKILL.md`: approved notes in `release-notes/<version>.md`, a `Bump version to vX.Y.Z` commit, an annotated tag, and the `Release` workflow, which reruns the gate, attaches the `.vsix` and `SHA256SUMS` to a GitHub Release, and publishes the same file to the Marketplace through trusted publishing (the `RyanEwen` publisher's policy names this repository and `release.yml`; no token is stored).
