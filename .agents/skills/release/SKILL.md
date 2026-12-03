---
name: release
description: Releases a new version of the extension. Gets the notes approved, bumps the version, tags vX.Y.Z, and lets CI create the GitHub Release and publish to the Marketplace. Use when asked to release, tag or publish the extension.
---

Publish the current `main` as a tagged version.

Invoking this skill authorises its own bump commit, tag and push. It still stops twice: for approval of the notes, and on a dirty tree.

1. **Check the tree.** `git status` is clean and `git fetch` shows `HEAD` equal to `origin/main`. Stop and report if not; never commit unrelated work with the release.
2. **Check a release is needed.** Read the changes since the last tag (`git log $(git describe --tags --abbrev=0)..HEAD`). If only docs, `.agents/`, `.github/` or test files changed, say so and ask whether a release is still wanted.
3. **Check the CLI pin.** Run `node scripts/update-cli-pin.mjs` to see whether Bitwarden has released a newer CLI. If the pin changes, commit it on its own and test sign-in, a fill and a passkey with the new CLI before going on.
4. **Run the gate.** `npm run validate` passes. CI on `main` is green for `HEAD` (`gh run list --branch main --limit 5`). When the change touches page scripts, passkeys or the CLI runner, also run `npm run test:browser` against a throwaway Vaultwarden (see `docs/development.md`).
5. **Choose the version.** SemVer for users: a major for anything that makes users change their setup (the extension id, a setting name, the minimum VS Code), a minor for new behaviour, a patch for fixes only. Below 1.0.0, a change that needs user action bumps the minor.
6. **Draft the notes and stop for approval.** Write the proposed `release-notes/<version>.md` in the reply: bullets only, no heading and no disclosure line, written for users (what they can do, what works better, any action they must take), not for implementers. Wait for the maintainer to approve or edit it. Change no files before that.
7. **Bump.** Run `npm version <version> --no-git-tag-version` (it updates `package.json` and `package-lock.json`), write the approved notes file, and commit all three together with the subject `Bump version to v<version>`.
8. **Tag and push.** `git tag -a v<version> -m "Bitwarden for VS Code (unofficial) <version>"`, then `git push origin main v<version>`.
9. **Watch the Release.** Follow the `Release` workflow for the tag (`gh run watch`). It reruns the gate, checks that the tag, version and notes agree, attaches the `.vsix` and `SHA256SUMS` to the GitHub Release, then a separate job publishes that file to the Marketplace through trusted publishing. If a step fails, report it; do not create or edit the Release by hand. A failed Marketplace job can be re-run on its own once the cause is fixed (`gh run rerun <run> --failed`).

Report: the version and why, who approved the notes, the tag, the Release URL, the workflow result, and whether the Marketplace was updated.
