import type * as vscode from 'vscode'

/** The secret storage key the session key is kept under. */
const SESSION_SECRET = 'vaultAutofill.sessionKey'

/**
 * Keeps the CLI session key across restarts, for the `stayUnlockedAfterRestart` setting.
 *
 * Uses VS Code's secret storage, which keeps secrets in the operating system's credential store
 * (Windows Credential Manager, the macOS keychain, or the Linux secret service; for a WSL or remote
 * window, on the local machine). Anyone who can run programs as the user can read it there, which
 * is why the setting is off by default.
 */
export class UnlockMemory {
  private lastStored: string | undefined
  /** True once the store is known to hold nothing, so repeated clears do not touch it. */
  private knownEmpty = false

  constructor(private readonly secrets: vscode.SecretStorage) {}

  /** The stored session key, if there is one. */
  async recall(): Promise<string | undefined> {
    this.lastStored = await this.secrets.get(SESSION_SECRET)
    this.knownEmpty = this.lastStored === undefined
    return this.lastStored
  }

  /** Stores the session key, skipping the write when it has not changed. */
  async remember(session: string): Promise<void> {
    if (session === this.lastStored) {
      return
    }
    this.lastStored = session
    this.knownEmpty = false
    await this.secrets.store(SESSION_SECRET, session)
  }

  /** Removes any stored session key. */
  async forget(): Promise<void> {
    if (this.knownEmpty) {
      return
    }
    this.lastStored = undefined
    this.knownEmpty = true
    await this.secrets.delete(SESSION_SECRET)
  }
}
