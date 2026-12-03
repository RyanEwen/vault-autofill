# Bitwarden for VS Code (unofficial): Agent Instructions

A VS Code extension that fills logins, one-time codes and passkeys from a Bitwarden or Vaultwarden vault into VS Code's integrated browser. It reaches the vault only through the official Bitwarden CLI and pages only through VS Code's proposed `browser` API. Published to the Visual Studio Marketplace as `ryanewen.vault-autofill`; MIT licensed; hosted on the maintainer's personal GitHub account.

## Standards

This repo follows the shared standards at https://github.com/Dynamic-Solutions-Canada/app-standards where they apply. It is not in their `SCOPE.md` and no stack index fits a single-package editor extension: it takes the Node and TypeScript tooling rules from https://github.com/Dynamic-Solutions-Canada/app-standards/blob/main/stacks/web.md and the release shape of a kit. Where this file differs from the standards, this file wins and says why.

Deliberate differences:

- **Licence:** MIT, chosen by the maintainer for this public extension, although personal projects default to PolyForm (HYG-1).
- **Name:** the display name starts with "Bitwarden", which BRAND-4 and Bitwarden's trademark rules discourage; the maintainer accepted that. The permanent identifiers (extension id `ryanewen.vault-autofill`, repo `vault-autofill`, settings prefix `vaultAutofill`) stay neutral so a forced rename only changes the display name. Never change those identifiers.
- **Changelog:** the Marketplace shows `CHANGELOG.md`, so `npm run package` assembles one from `release-notes/` into the package; it is never committed (DOCS-11).

## Architecture

See [docs/development.md](docs/development.md) for the processes, the file map and the page protocol.

## Conventions and gotchas

- **Pages are untrusted.** Take origins from `PageAgent`'s frame records, never from a message; validate every page message (`ceremony-validation.ts`); answer only by context `uniqueId`; refuse requests from background tabs and unfocused documents; and let the user decide in a VS Code picker, never in page DOM.
- **Write whole items.** `bw edit` clears any field a request leaves out (an item saved without `login.fido2Credentials` loses its passkey). Use `Vault.updateItem`, which syncs, reads the fresh item and writes it back whole.
- **Never put secrets in arguments.** Passwords, session keys and API keys go through the environment; item JSON through standard input. `bw-cli.ts` refuses arguments outside a safe character set because Windows runs `bw` through `cmd.exe`.
- **Bitwarden passkey format:** one passkey per login (clients read only the first), ES256 on P-256, GUID credential ids, counter 0 for new ones, incremented and saved before signing only when above 0. Never claim user verification without a master-password check.
- **The CLI is downloaded, never shipped.** The extension downloads Bitwarden's official CLI on first use and checks it against `CLI_PIN` in `src/vault/cli-installer.ts`. Update the pin only with `scripts/update-cli-pin.mjs`, never by hand, and never bundle the CLI (it is GPL).
- **The proposed API can change with any VS Code release.** `src/types/vscode.proposed.browser.d.ts` is copied from the VS Code tag matching `engines.vscode`; update both together.
- **Settings that weaken security are `application` scoped** so a workspace cannot set them. Keep new ones that way.
- `npm run test:browser` edits vault items; never point it at a real account.

## Commands

| Command                | Proves                                                                | Does not prove                                                            |
| ---------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `npm run validate`     | Formatting, lint, types, icons, unit tests, build                     | Anything in a real browser or vault                                       |
| `npm run test:browser` | Page scripts, controllers and the CLI end to end in headless Chromium | VS Code's own browser plumbing; Bitwarden's apps reading passkeys         |
| `npm run package`      | A Marketplace-ready `.vsix`                                           | That VS Code loads it (install it and check the Bitwarden output channel) |
