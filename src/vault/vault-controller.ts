import * as vscode from 'vscode'

import { askMasterPassword, pickOne } from '../ui/pick'
import { BwError } from './bw-cli'
import { settings, SETTINGS_SECTION } from '../settings'
import type { UnlockMemory } from './unlock-memory'
import type { UnlockResult, Vault } from './vault'

/** This extension's id, for opening its settings. Permanent: never change it. */
const EXTENSION_ID = 'ryanewen.vault-autofill'

/** Two-step login methods the CLI accepts (Bitwarden's provider numbers). */
const TWO_STEP_AUTHENTICATOR = 0
const TWO_STEP_EMAIL = 1
const TWO_STEP_YUBIKEY = 3
/** Picker value for signing in with an API key instead of a code. */
const USE_API_KEY = -1
/** A personal API key's client_id. */
const API_CLIENT_ID = /^user\.[\w-]+$/

/** Shapes the argument check accepts: a plain email address and a one-time code. */
const EMAIL = /^[\w.+-]+@[\w.-]+$/
const TWO_STEP_CODE = /^[\w-]{4,64}$/

/** A server address the CLI accepts and the argument check passes: https, host, optional port and path. */
const SERVER_URL = /^https?:\/\/[\w.-]+(:\d+)?(\/[\w./-]*)?$/

/**
 * The vault's place in VS Code: the status bar item, the unlock and master-password prompts, and
 * the timers that sync and auto-lock it.
 */
export class VaultController implements vscode.Disposable {
  private readonly statusItem = vscode.window.createStatusBarItem(
    'vaultAutofill.status',
    vscode.StatusBarAlignment.Right,
    100,
  )
  private readonly disposables: vscode.Disposable[] = [this.statusItem]
  private syncTimer: NodeJS.Timeout | undefined
  private idleTimer: NodeJS.Timeout | undefined
  /** When the master password was last checked, for passkeys that ask for user verification. */
  private lastVerifiedAt = 0
  private unlocking: Promise<boolean> | undefined
  private lastState: Vault['state'] = 'unknown'
  private shuttingDown = false

  constructor(
    private readonly vault: Vault,
    private readonly log: vscode.LogOutputChannel,
    private readonly memory: UnlockMemory,
  ) {
    this.statusItem.name = 'Bitwarden'
    this.statusItem.command = 'vaultAutofill.showStatus'
    this.disposables.push(
      { dispose: vault.onDidChange(() => this.onVaultChanged()) },
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(SETTINGS_SECTION)) {
          this.scheduleSync()
          this.touch()
          void this.keepUnlockMemoryCurrent()
        }
      }),
    )
    this.render()
    this.statusItem.show()
  }

  /**
   * Keeps the status bar current and the timers right for every route into or out of the
   * unlocked state (unlock, sign-in, API key, a lock from the CLI).
   */
  private onVaultChanged(): void {
    const state = this.vault.state
    if (state !== this.lastState) {
      if (state === 'unlocked') {
        this.touch()
        this.scheduleSync()
      } else if (this.lastState === 'unlocked') {
        clearTimeout(this.idleTimer)
        clearTimeout(this.syncTimer)
      }
      this.lastState = state
    }
    void this.keepUnlockMemoryCurrent()
    this.render()
  }

  /**
   * Keeps the stored session key in step with the vault: stored while unlocked with
   * `stayUnlockedAfterRestart` on, removed on any lock, sign-out, or when the setting goes off.
   */
  private async keepUnlockMemoryCurrent(): Promise<void> {
    try {
      const session = this.vault.sessionKeyForStorage
      if (
        settings.stayUnlockedAfterRestart() &&
        this.vault.state === 'unlocked' &&
        session
      ) {
        await this.memory.remember(session)
      } else if (!this.shuttingDown) {
        await this.memory.forget()
      }
    } catch (error) {
      this.log.warn(`Could not update the remembered unlock: ${String(error)}`)
    }
  }

  /** Reads the CLI's status once at startup so the status bar is right from the start. */
  async initialize(): Promise<void> {
    // With stayUnlockedAfterRestart, pick up the key kept from the last run first.
    if (settings.stayUnlockedAfterRestart()) {
      const session = await this.memory.recall().catch(() => undefined)
      if (session && (await this.vault.resume(session))) {
        this.log.info('Stayed unlocked from the last session.')
        return
      }
    }
    await this.vault
      .refreshStatus()
      .catch((error: unknown) =>
        this.log.warn(`Bitwarden CLI status check failed: ${String(error)}`),
      )
  }

  /**
   * Makes sure the vault is unlocked, asking for the master password if needed. Explains what to
   * do when the CLI is missing or not signed in.
   *
   * @returns Whether the vault is unlocked afterwards.
   */
  async ensureUnlocked(): Promise<boolean> {
    // No touch() here: a page asking must not postpone the auto-lock; only completed actions do.
    if (this.vault.state === 'unlocked') {
      return true
    }
    // Two pages asking at once share one prompt.
    this.unlocking ??= this.unlockFlow().finally(
      () => (this.unlocking = undefined),
    )
    return this.unlocking
  }

  /**
   * Asks for the master password again: for items set to re-prompt, and for passkeys whose site
   * requires user verification.
   *
   * @param purpose Shown in the prompt, such as "Sign in to github.com with a passkey".
   * @param reuseRecent Accept a check made within the `passkeys.verificationMinutes` window instead of asking again.
   */
  async verifyUser(
    purpose: string,
    reuseRecent: boolean,
    token?: vscode.CancellationToken,
  ): Promise<boolean> {
    if (reuseRecent && this.hasRecentVerification()) {
      return true
    }

    const verified = await askMasterPassword({
      title: 'Bitwarden: Verify it is you',
      prompt: `${purpose}. Enter your master password.`,
      token,
      check: async (password) =>
        (await this.vault.verifyMasterPassword(password))
          ? undefined
          : 'That master password is not correct.',
    })
    if (verified) {
      this.lastVerifiedAt = Date.now()
    }
    return verified
  }

  /** Whether the master password was checked within the `passkeys.verificationMinutes` window. */
  hasRecentVerification(): boolean {
    const windowMinutes = settings.verificationMinutes()
    return (
      windowMinutes > 0 &&
      Date.now() - this.lastVerifiedAt < windowMinutes * 60_000
    )
  }

  /** Records vault use, restarting the auto-lock countdown. */
  touch(): void {
    clearTimeout(this.idleTimer)
    const minutes = settings.lockAfterIdleMinutes()
    if (minutes > 0 && this.vault.state === 'unlocked') {
      this.idleTimer = setTimeout(
        () => void this.lock('idle'),
        minutes * 60_000,
      )
    }
  }

  /**
   * Locks the vault. After the idle timeout, `timeoutAction` may ask for a full sign-out instead,
   * which also removes the extension's local copy of the vault.
   */
  async lock(reason: 'user' | 'idle' = 'user'): Promise<void> {
    clearTimeout(this.idleTimer)
    this.lastVerifiedAt = 0
    if (reason === 'idle' && settings.timeoutAction() === 'logOut') {
      await this.vault.logOut()
      this.log.info('Signed out after the idle timeout.')
      return
    }
    await this.vault.lock()
    this.scheduleSync()
    if (reason === 'idle') {
      this.log.info('Locked the vault after the idle timeout.')
    }
  }

  async sync(): Promise<void> {
    if (!(await this.ensureUnlocked())) {
      return
    }
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: 'Syncing Bitwarden vault',
      },
      () => this.vault.sync(),
    )
  }

  /** The status bar's menu: account details and the actions that fit the current state. */
  async showStatus(): Promise<void> {
    await this.vault.refreshStatus().catch(() => undefined)
    const account = this.vault.account
    type Action = 'unlock' | 'lock' | 'sync' | 'login' | 'explain' | 'settings'
    const items: (vscode.QuickPickItem & { action?: Action })[] = []

    if (account.email) {
      items.push({
        label: account.email,
        description: account.serverUrl ?? 'bitwarden.com',
        kind: vscode.QuickPickItemKind.Separator,
      })
    }
    switch (this.vault.state) {
      case 'unlocked':
        items.push(
          {
            label: '$(sync) Sync now',
            description: account.lastSync
              ? `Last synced ${timeAgo(account.lastSync)}`
              : undefined,
            action: 'sync',
          },
          { label: '$(lock) Lock', action: 'lock' },
        )
        break
      case 'locked':
        items.push({ label: '$(unlock) Unlock', action: 'unlock' })
        break
      case 'unauthenticated':
        items.push({
          label: '$(account) Sign in',
          action: 'login',
        })
        break
      default:
        items.push({ label: "$(warning) Show what's wrong", action: 'explain' })
        break
    }
    items.push({ label: '$(gear) Settings', action: 'settings' })

    const chosen = await vscode.window.showQuickPick(items, {
      title: 'Bitwarden',
    })
    switch (chosen?.action) {
      case 'unlock':
        await this.ensureUnlocked()
        break
      case 'lock':
        await this.lock()
        break
      case 'sync':
        await this.sync()
        break
      case 'login':
        void this.signIn()
        break
      case 'explain':
        void this.explainState()
        break
      case 'settings':
        await this.openSettings()
        break
    }
  }

  /** Opens VS Code's settings filtered to this extension. */
  async openSettings(): Promise<void> {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      `@ext:${EXTENSION_ID}`,
    )
  }

  dispose(): void {
    clearTimeout(this.syncTimer)
    clearTimeout(this.idleTimer)
    for (const disposable of this.disposables) {
      disposable.dispose()
    }
    // With stayUnlockedAfterRestart the CLI is left unlocked so the kept key still works next
    // time; only this process forgets it. Otherwise lock, which also invalidates the key.
    this.shuttingDown = true
    if (
      settings.stayUnlockedAfterRestart() &&
      this.vault.state === 'unlocked'
    ) {
      this.vault.release()
    } else {
      void this.vault.lock()
    }
  }

  private async unlockFlow(): Promise<boolean> {
    // Messages here are not awaited: the shared unlock promise must not wait for a notification
    // to be dismissed, or every page request would stall behind it.
    try {
      await this.vault.refreshStatus()
    } catch (error) {
      void this.reportError(error)
      return false
    }

    if (this.vault.state === 'unlocked') {
      return true
    }
    if (this.vault.state !== 'locked') {
      void this.explainState()
      return false
    }

    const unlocked = await askMasterPassword({
      title: 'Bitwarden: Unlock vault',
      prompt: this.vault.account.email
        ? `Master password for ${this.vault.account.email}`
        : 'Master password',
      check: async (password) => {
        try {
          this.reportOffline(await this.vault.unlock(password))
          return undefined
        } catch (error) {
          if (error instanceof BwError && error.kind === 'invalidPassword') {
            return 'That master password is not correct.'
          }
          throw error
        }
      },
    })

    if (unlocked) {
      this.lastVerifiedAt = Date.now()
    }
    return unlocked
  }

  /** Says when an unlock used the local copy because the server could not be reached. */
  private reportOffline(result: UnlockResult): void {
    if (!result.synced) {
      this.log.warn(
        `Unlocked without syncing: ${result.syncError ?? 'unknown error'}`,
      )
      void vscode.window.showWarningMessage(
        'Unlocked with the last synced copy of your vault: the server could not be reached. It will sync when it can.',
      )
    }
  }

  /** Tells the user what to do when the CLI is missing, signed out, or failing. */
  private async explainState(): Promise<void> {
    if (this.vault.state === 'error' || this.vault.state === 'unknown') {
      const choice = await vscode.window.showErrorMessage(
        `Bitwarden: the CLI could not be checked${this.vault.lastError ? `: ${this.vault.lastError}` : '.'}`,
        'Retry',
        'Show Log',
      )
      if (choice === 'Retry') {
        await this.vault.refreshStatus().catch(() => undefined)
      } else if (choice === 'Show Log') {
        this.log.show()
      }
      return
    }
    if (this.vault.state === 'missingCli') {
      const choice = await vscode.window.showWarningMessage(
        'The Bitwarden CLI (bw) was not found. Install it, or set its path in this extension’s settings.',
        'Open Settings',
        'Get the CLI',
      )
      if (choice === 'Open Settings') {
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          'vaultAutofill.cliPath',
        )
      } else if (choice === 'Get the CLI') {
        await vscode.env.openExternal(
          vscode.Uri.parse('https://bitwarden.com/help/cli/'),
        )
      }
      return
    }
    if (this.vault.state === 'unauthenticated') {
      const choice = await vscode.window.showInformationMessage(
        'Sign in to Bitwarden for the integrated browser. This sign-in is separate from any bw you use in a terminal.',
        'Sign In',
      )
      if (choice === 'Sign In') {
        void this.signIn()
      }
    }
  }

  /**
   * Signs the extension's own CLI copy in, entirely in VS Code: server, email, master password,
   * then a two-step code when the account uses one. Signing in also unlocks. Only the methods the
   * CLI supports can be used: authenticator app, email and YubiKey OTP (not Duo or security keys).
   */
  async signIn(): Promise<void> {
    if (this.vault.state === 'locked' || this.vault.state === 'unlocked') {
      const account = this.vault.account
      const choice = await vscode.window.showWarningMessage(
        `Sign out of ${account.email ?? 'the current account'} and sign in again?`,
        {
          modal: true,
          detail:
            'The extension’s local copy of the vault is removed. Your vault on the server is not touched.',
        },
        'Sign Out and Continue',
      )
      if (choice !== 'Sign Out and Continue') {
        return
      }
      await this.vault.logOut()
    }

    const server = await vscode.window.showInputBox({
      title: 'Bitwarden: Sign in (1 of 3)',
      prompt:
        'Server address, such as https://vault.example.com for Vaultwarden. Leave empty for bitwarden.com.',
      value: this.vault.account.serverUrl ?? '',
      ignoreFocusOut: true,
      validateInput: (value) =>
        !value.trim() || SERVER_URL.test(value.trim())
          ? undefined
          : 'Enter an address starting with https:// (or http:// for a server on your own network).',
    })
    if (server === undefined) {
      return
    }
    try {
      await this.vault.configureServer(server.trim() || 'bitwarden.com')
    } catch (error) {
      await this.reportError(error)
      return
    }

    const email = await vscode.window.showInputBox({
      title: 'Bitwarden: Sign in (2 of 3)',
      prompt: 'Email address',
      value: this.vault.account.email ?? '',
      ignoreFocusOut: true,
      validateInput: (value) =>
        EMAIL.test(value.trim())
          ? undefined
          : 'Enter your account’s email address.',
    })
    if (email === undefined) {
      return
    }

    // Kept for the second sign-in attempt a two-step code needs; it lives only as long as this call.
    let password: string | undefined
    let needsCode = false
    const signedIn = await askMasterPassword({
      title: 'Bitwarden: Sign in (3 of 3)',
      prompt: `Master password for ${email.trim()}`,
      check: async (value) => {
        try {
          await this.vault.logIn(email.trim(), value)
          return undefined
        } catch (error) {
          if (error instanceof BwError && error.kind === 'twoFactorRequired') {
            password = value
            needsCode = true
            return undefined
          }
          if (error instanceof BwError && error.kind === 'invalidPassword') {
            return 'The email or master password is not correct.'
          }
          throw error
        }
      },
    })

    if (signedIn && needsCode && password !== undefined) {
      await this.completeTwoStep(email.trim(), password)
    }

    if (this.vault.state === 'unlocked') {
      this.lastVerifiedAt = Date.now()
      this.touch()
      this.scheduleSync()
      vscode.window.setStatusBarMessage(
        `$(unlock) Signed in to Bitwarden as ${email.trim()}`,
        5_000,
      )
    }
  }

  /** Asks for the two-step method and code, and finishes signing in. */
  private async completeTwoStep(
    email: string,
    password: string,
  ): Promise<void> {
    const method = await pickOne(
      [
        {
          label: '$(device-mobile) Authenticator app',
          value: TWO_STEP_AUTHENTICATOR,
        },
        {
          label: '$(mail) Email',
          description: 'A code is sent to your email',
          value: TWO_STEP_EMAIL,
        },
        { label: '$(key) YubiKey OTP', value: TWO_STEP_YUBIKEY },
        {
          label: '$(gist-secret) Use an API key instead',
          description: 'Also for a bitwarden.com new-device code',
          value: USE_API_KEY,
        },
      ],
      {
        title: 'Bitwarden: Two-step login',
        placeholder: 'Which two-step method do you use?',
      },
    )
    if (method === undefined) {
      return
    }
    if (method === USE_API_KEY) {
      await this.signInWithApiKey(password)
      return
    }

    if (method === TWO_STEP_EMAIL) {
      // Asking without a code makes the server send one.
      try {
        await this.vault.logIn(email, password, { method })
      } catch (error) {
        if (!(error instanceof BwError && error.kind === 'twoFactorRequired')) {
          await this.reportError(error)
          return
        }
      }
    }

    let needsApiKey = false
    const box = vscode.window.createInputBox()
    await new Promise<void>((resolve) => {
      box.title = 'Bitwarden: Two-step login'
      box.prompt =
        method === TWO_STEP_EMAIL
          ? `Code from the email sent to ${email}`
          : method === TWO_STEP_YUBIKEY
            ? 'Touch your YubiKey'
            : 'Code from your authenticator app'
      box.ignoreFocusOut = true
      box.onDidChangeValue(() => (box.validationMessage = undefined))
      box.onDidAccept(async () => {
        // Codes are often shown in groups ("123 456"); the CLI wants them joined.
        const code = box.value.replace(/\s+/g, '')
        if (!TWO_STEP_CODE.test(code) || box.busy) {
          box.validationMessage = 'Enter the code.'
          return
        }
        box.busy = true
        box.enabled = false
        try {
          await this.vault.logIn(email, password, { method, code })
          box.hide()
        } catch (error) {
          if (error instanceof BwError && error.kind === 'twoFactorRequired') {
            // The code was accepted, then the server asked for a new-device code, which the CLI
            // only takes in a terminal. An API key avoids that check.
            needsApiKey = true
            box.hide()
            return
          }
          box.validationMessage =
            error instanceof BwError && error.kind !== 'failed'
              ? 'That code was not accepted. Try again.'
              : error instanceof Error
                ? error.message
                : String(error)
          box.value = ''
        } finally {
          box.busy = false
          box.enabled = true
        }
      })
      box.onDidHide(() => resolve())
      box.show()
    })
    box.dispose()

    if (needsApiKey) {
      const choice = await vscode.window.showInformationMessage(
        'Bitwarden wants to confirm this new device with an emailed code, which can only be entered through an API key sign-in here.',
        'Use API Key',
      )
      if (choice === 'Use API Key') {
        await this.signInWithApiKey(password)
      }
    }
  }

  /**
   * Signs in with a personal API key (web vault: Settings, Security, Keys, View API key), then
   * unlocks with the master password already entered.
   */
  private async signInWithApiKey(password: string): Promise<void> {
    const clientId = await vscode.window.showInputBox({
      title: 'Bitwarden: Sign in with API key',
      prompt:
        'client_id from your web vault (Settings, Security, Keys, View API key)',
      ignoreFocusOut: true,
      validateInput: (value) =>
        API_CLIENT_ID.test(value.trim())
          ? undefined
          : 'A personal client_id starts with "user."',
    })
    if (clientId === undefined) {
      return
    }
    await askMasterPassword({
      title: 'Bitwarden: Sign in with API key',
      prompt: 'client_secret',
      check: async (secret) => {
        try {
          await this.vault.logInWithApiKey(
            clientId.trim(),
            secret.trim(),
            password,
          )
          return undefined
        } catch (error) {
          if (error instanceof BwError && error.kind === 'invalidApiKey') {
            return 'That client_id or client_secret is not correct.'
          }
          if (error instanceof BwError && error.kind === 'invalidPassword') {
            await this.vault.logOut()
            throw new Error(
              'Signed in, but the master password did not unlock the vault. Sign in again.',
              { cause: error },
            )
          }
          throw error
        }
      },
    })
  }

  private scheduleSync(): void {
    clearTimeout(this.syncTimer)
    const minutes = settings.syncIntervalMinutes()
    if (minutes <= 0 || this.vault.state !== 'unlocked') {
      return
    }
    this.syncTimer = setTimeout(async () => {
      try {
        await this.vault.sync()
      } catch (error) {
        this.log.warn(`Background sync failed: ${String(error)}`)
      }
      this.scheduleSync()
    }, minutes * 60_000)
  }

  private async reportError(error: unknown): Promise<void> {
    if (
      error instanceof BwError &&
      (error.kind === 'notFound' || error.kind === 'unauthenticated')
    ) {
      await this.explainState()
      return
    }
    this.log.error(`Bitwarden CLI error: ${String(error)}`)
    void vscode.window.showErrorMessage(
      `Bitwarden: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  private render(): void {
    switch (this.vault.state) {
      case 'unlocked':
        this.statusItem.text = '$(unlock) Bitwarden'
        this.statusItem.tooltip = `Vault unlocked${this.vault.account.email ? ` (${this.vault.account.email})` : ''}`
        break
      case 'locked':
        this.statusItem.text = '$(lock) Bitwarden'
        this.statusItem.tooltip = 'Vault locked. Click to unlock.'
        break
      case 'unauthenticated':
        this.statusItem.text = '$(account) Bitwarden'
        this.statusItem.tooltip = 'Not signed in. Click to sign in.'
        break
      case 'error':
        this.statusItem.text = '$(error) Bitwarden'
        this.statusItem.tooltip = `The Bitwarden CLI could not be checked. Click for details.`
        break
      case 'missingCli':
        this.statusItem.text = '$(warning) Bitwarden'
        this.statusItem.tooltip = 'The Bitwarden CLI was not found.'
        break
      default:
        this.statusItem.text = '$(loading~spin) Bitwarden'
        this.statusItem.tooltip = 'Checking the Bitwarden CLI'
    }
  }
}

/**
 * How long ago something happened, in words. Relative time avoids showing a clock time in the
 * wrong zone: in WSL and remote windows the extension host often runs in UTC.
 */
function timeAgo(when: Date): string {
  const minutes = Math.round((Date.now() - when.getTime()) / 60_000)
  if (minutes < 1) {
    return 'just now'
  }
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
  }
  const hours = Math.round(minutes / 60)
  if (hours < 48) {
    return `${hours} hour${hours === 1 ? '' : 's'} ago`
  }
  const days = Math.round(hours / 24)
  return `${days} days ago`
}
