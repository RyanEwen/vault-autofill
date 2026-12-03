import { BwError, type BwCli } from './bw-cli'
import { isActiveLogin, type VaultItem } from './vault-item'

/**
 * Where the CLI's account stands. `unknown` until the first status check finishes; `error` when
 * that check failed for a reason other than a missing CLI (see `lastError`).
 */
export type VaultState =
  'unknown' | 'error' | 'missingCli' | 'unauthenticated' | 'locked' | 'unlocked'

/** How an unlock went: `synced` is false when the server could not be reached and the local copy was used. */
export interface UnlockResult {
  synced: boolean
  syncError?: string
}

/** What `bw status` prints. */
interface BwStatus {
  status: 'unauthenticated' | 'locked' | 'unlocked'
  userEmail?: string | null
  serverUrl?: string | null
  lastSync?: string | null
}

/** Account details shown in the status menu. */
export interface VaultAccount {
  email: string | undefined
  serverUrl: string | undefined
  lastSync: Date | undefined
}

type Listener = () => void

/**
 * The unlocked vault, reached only through the Bitwarden CLI.
 *
 * Holds the session key and a decrypted copy of the login items in memory while unlocked, and
 * forgets both on lock. Never writes the master password or the session key anywhere.
 */
export class Vault {
  private session: string | undefined
  private items: VaultItem[] = []
  private currentState: VaultState = 'unknown'
  private currentAccount: VaultAccount = {
    email: undefined,
    serverUrl: undefined,
    lastSync: undefined,
  }
  private readonly listeners = new Set<Listener>()
  /** Bumped on every lock, so results of work started before it are dropped, never kept in memory. */
  private generation = 0
  private failure: string | undefined

  constructor(private readonly cli: BwCli) {}

  get state(): VaultState {
    return this.currentState
  }

  get account(): VaultAccount {
    return this.currentAccount
  }

  /** Why the last status check failed, when the state is `error`. */
  get lastError(): string | undefined {
    return this.failure
  }

  /** The CLI's private data folder for this extension, if it has one. */
  get cliDataDir(): string | undefined {
    return this.cli.dataDir
  }

  /**
   * Points the CLI at a server before signing in, such as a Vaultwarden address. The CLI only
   * allows this while signed out.
   *
   * @param url An `https://` address, or `bitwarden.com` for Bitwarden's own cloud.
   */
  async configureServer(url: string): Promise<void> {
    await this.cli.run({ args: ['config', 'server', url] })
    await this.refreshStatus().catch(() => undefined)
  }

  /** Login items from the last sync. Empty while locked. */
  get logins(): readonly VaultItem[] {
    return this.items
  }

  /** Subscribes to state and item changes. Returns the unsubscribe function. */
  onDidChange(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Asks the CLI where the account stands. A vault this extension did not unlock reads as locked,
   * because the CLI only counts it unlocked with the session key.
   */
  async refreshStatus(): Promise<VaultState> {
    try {
      const status = await this.cli.runJson<BwStatus>({
        args: ['status'],
        session: () => this.session,
      })
      this.failure = undefined
      this.currentAccount = {
        email: status.userEmail ?? undefined,
        serverUrl: status.serverUrl ?? undefined,
        lastSync: status.lastSync ? new Date(status.lastSync) : undefined,
      }
      if (status.status !== 'unlocked') {
        this.forget()
      }
      this.setState(status.status)
    } catch (error) {
      this.forget()
      if (error instanceof BwError && error.kind === 'notFound') {
        this.failure = error.message
        this.setState('missingCli')
      } else {
        this.failure = error instanceof Error ? error.message : String(error)
        this.setState('error')
      }
      throw error
    }
    return this.currentState
  }

  /**
   * Unlocks with the master password and loads the items.
   *
   * The password reaches the CLI through `BW_PASSWORD` in the child's environment only.
   *
   * @throws BwError with kind `invalidPassword` for a wrong password, `unauthenticated` when the CLI is not signed in.
   */
  async unlock(masterPassword: string): Promise<UnlockResult> {
    this.session = await this.cli.run({
      args: ['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'],
      env: { BW_PASSWORD: masterPassword },
    })
    this.setState('unlocked')
    return this.loadAfterUnlock()
  }

  /**
   * Signs the CLI in and unlocks in one step, so no terminal is needed. Sign-in returns a session
   * key just as unlocking does. The password reaches the CLI through `BW_PASSWORD` only; the
   * one-time code, when given, is an argument, which is acceptable for a code that expires in
   * seconds.
   *
   * @param twoFactor The two-step method (0 authenticator app, 1 email, 3 YubiKey OTP) and its code.
   *   Passing the email method without a code makes the server send the code.
   * @throws BwError `twoFactorRequired` when a code is needed, `invalidPassword` for wrong credentials.
   */
  async logIn(
    email: string,
    masterPassword: string,
    twoFactor?: { method: number; code?: string },
  ): Promise<UnlockResult> {
    const args = ['login', email, '--passwordenv', 'BW_PASSWORD', '--raw']
    if (twoFactor) {
      args.push('--method', String(twoFactor.method))
      if (twoFactor.code) {
        args.push('--code', twoFactor.code)
      }
    }
    this.session = await this.cli.run({
      args,
      env: { BW_PASSWORD: masterPassword },
    })
    await this.refreshStatus().catch(() => undefined)
    this.setState('unlocked')
    return this.loadAfterUnlock()
  }

  /**
   * Signs in with a personal API key, then unlocks with the master password. API key sign-in
   * skips two-step login and bitwarden.com's new-device email check, which the CLI can only take
   * in an interactive terminal. The key reaches the CLI through the environment only.
   *
   * @throws BwError `invalidApiKey` for a wrong key, `invalidPassword` for a wrong master password.
   */
  async logInWithApiKey(
    clientId: string,
    clientSecret: string,
    masterPassword: string,
  ): Promise<UnlockResult> {
    await this.cli.run({
      args: ['login', '--apikey'],
      env: { BW_CLIENTID: clientId, BW_CLIENTSECRET: clientSecret },
    })
    return this.unlock(masterPassword)
  }

  /**
   * Picks up a session key kept from an earlier run (the `stayUnlockedAfterRestart` setting).
   *
   * @returns Whether the CLI accepted it; a key from before a lock or sign-out no longer works.
   */
  async resume(session: string): Promise<boolean> {
    this.session = session
    const state = await this.refreshStatus().catch(() => this.currentState)
    if (state !== 'unlocked') {
      this.forget()
      return false
    }
    await this.loadAfterUnlock().catch(() => undefined)
    return this.currentState === 'unlocked'
  }

  /** The current session key, for keeping it across restarts. */
  get sessionKeyForStorage(): string | undefined {
    return this.session
  }

  /**
   * Forgets the session key and items in memory without locking the CLI, so a kept key still
   * works after a restart. Used when VS Code shuts down with `stayUnlockedAfterRestart` on.
   */
  release(): void {
    this.forget()
  }

  /** Signs the CLI out, removing its local vault copy, so another account or server can be used. */
  async logOut(): Promise<void> {
    this.forget()
    await this.cli.run({ args: ['logout'] }).catch(() => undefined)
    this.setState('unauthenticated')
  }

  /**
   * Checks the master password again, for items set to re-prompt and passkeys that require user
   * verification. A successful check replaces the session key, since unlocking issues a new one.
   */
  async verifyMasterPassword(masterPassword: string): Promise<boolean> {
    try {
      this.session = await this.cli.run({
        args: ['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'],
        env: { BW_PASSWORD: masterPassword },
      })
      // The new key replaces the old one; listeners keep any stored copy current.
      this.emit()
      return true
    } catch (error) {
      if (error instanceof BwError && error.kind === 'invalidPassword') {
        return false
      }
      throw error
    }
  }

  /** Locks the CLI's vault and forgets everything decrypted. */
  async lock(): Promise<void> {
    const session = this.session
    this.forget()
    this.setState(
      this.currentState === 'unlocked' ? 'locked' : this.currentState,
    )
    if (session) {
      await this.cli.run({ args: ['lock'], session }).catch(() => undefined)
    }
  }

  /** Pulls changes from the server and reloads the login items. */
  async sync(): Promise<void> {
    this.requireSession()
    await this.guard(this.cli.run({ args: ['sync'], session: this.sessionKey }))
    await this.reloadItems()
    this.currentAccount = { ...this.currentAccount, lastSync: new Date() }
    this.emit()
  }

  /** Reads one item fresh from the CLI's local copy. */
  async getItem(id: string): Promise<VaultItem> {
    return this.guard(
      this.cli.runJson<VaultItem>({
        args: ['get', 'item', id],
        session: this.sessionKey,
      }),
    )
  }

  /**
   * The item's current one-time code. The CLI refuses this for accounts without Premium unless the
   * item belongs to an organization that allows it, and that refusal is passed on unchanged.
   */
  async getTotp(id: string): Promise<string> {
    return this.guard(
      this.cli.run({
        args: ['get', 'totp', id],
        session: this.sessionKey,
      }),
    )
  }

  /**
   * Changes an item safely: syncs, reads the server's current copy, applies `change` to that copy
   * and writes the whole item back. Writing the full item matters because the CLI clears any field
   * an edit leaves out; syncing first matters because the server rejects edits made from an
   * out-of-date copy.
   *
   * @param change Mutates the fresh item in place.
   * @returns The item as saved.
   */
  async updateItem(
    id: string,
    change: (item: VaultItem) => void,
  ): Promise<VaultItem> {
    this.requireSession()
    await this.guard(this.cli.run({ args: ['sync'], session: this.sessionKey }))
    const item = await this.getItem(id)
    change(item)
    const saved = await this.guard(
      this.cli.runJson<VaultItem>({
        args: ['edit', 'item', id],
        session: this.sessionKey,
        input: encodeRequest(item),
      }),
    )
    this.replaceCachedItem(saved)
    return saved
  }

  /**
   * Creates a new login item, starting from the CLI's own item template so every field it expects is present.
   *
   * @param fill Sets the new item's fields on the template.
   */
  async createLogin(fill: (item: VaultItem) => void): Promise<VaultItem> {
    this.requireSession()
    const template = await this.guard(
      this.cli.runJson<VaultItem>({
        args: ['get', 'template', 'item'],
        session: this.sessionKey,
      }),
    )
    const loginTemplate = await this.guard(
      this.cli.runJson<VaultItem['login']>({
        args: ['get', 'template', 'item.login'],
        session: this.sessionKey,
      }),
    )
    template.type = 1
    template.notes = null
    template.login = {
      ...loginTemplate,
      uris: [],
      username: null,
      password: null,
      totp: null,
      fido2Credentials: [],
    }
    fill(template)
    const saved = await this.guard(
      this.cli.runJson<VaultItem>({
        args: ['create', 'item'],
        session: this.sessionKey,
        input: encodeRequest(template),
      }),
    )
    this.replaceCachedItem(saved)
    return saved
  }

  /**
   * Loads the items after an unlock. Syncs first; when the server cannot be reached the CLI's
   * local copy is used, so the vault still unlocks offline.
   */
  private async loadAfterUnlock(): Promise<UnlockResult> {
    try {
      await this.sync()
      return { synced: true }
    } catch (error) {
      if (
        error instanceof BwError &&
        (error.kind === 'locked' || error.kind === 'unauthenticated')
      ) {
        throw error
      }
      await this.reloadItems()
      this.emit()
      return {
        synced: false,
        syncError: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async reloadItems(): Promise<void> {
    const generation = this.generation
    const all = await this.guard(
      this.cli.runJson<VaultItem[]>({
        args: ['list', 'items'],
        session: this.sessionKey,
      }),
    )
    // Locked while the list was loading: keep nothing.
    if (generation === this.generation) {
      this.items = all.filter(isActiveLogin)
    }
  }

  /** Reads the session key when a queued CLI command actually runs. */
  private readonly sessionKey = (): string | undefined => this.session

  private replaceCachedItem(item: VaultItem): void {
    if (!this.session) {
      return
    }
    const rest = this.items.filter((existing) => existing.id !== item.id)
    this.items = isActiveLogin(item) ? [...rest, item] : rest
    this.emit()
  }

  private requireSession(): string {
    if (!this.session) {
      throw new BwError('The vault is locked.', 'locked')
    }
    return this.session
  }

  /** Notices when the CLI has locked or signed out underneath us (for example `bw lock` in a terminal). */
  private async guard<T>(operation: Promise<T>): Promise<T> {
    try {
      return await operation
    } catch (error) {
      if (
        error instanceof BwError &&
        (error.kind === 'locked' || error.kind === 'unauthenticated')
      ) {
        this.forget()
        this.setState(error.kind === 'locked' ? 'locked' : 'unauthenticated')
      }
      throw error
    }
  }

  private forget(): void {
    this.generation += 1
    this.session = undefined
    this.items = []
  }

  private setState(state: VaultState): void {
    if (state !== this.currentState) {
      this.currentState = state
    }
    this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}

/** `bw create` and `bw edit` take the item as base64-encoded JSON on standard input, the same as `bw encode` produces. */
export function encodeRequest(item: unknown): string {
  return Buffer.from(JSON.stringify(item), 'utf8').toString('base64')
}
