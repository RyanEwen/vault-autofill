import * as vscode from 'vscode'

import type { PageMessageSource } from '../browser/page-agent'
import { settings } from '../settings'
import { pickOne, type PickItem } from '../ui/pick'
import { itemMatchesUrl } from '../vault/uri-matching'
import type { Vault } from '../vault/vault'
import type { VaultController } from '../vault/vault-controller'
import {
  describeLogin,
  passkeyOf,
  requiresReprompt,
  type VaultItem,
  type VaultPasskey,
} from '../vault/vault-item'
import {
  buildClientDataJson,
  createPasskey,
  ES256,
  isDiscoverable,
  passkeyCounter,
  signAssertion,
} from './authenticator'
import { parsePasskeyMessage, readRequestId } from './ceremony-validation'
import type {
  AssertedCredentialMessage,
  CreatedCredentialMessage,
  CreateOptionsMessage,
  GetOptionsMessage,
  HostToPagePasskeyMessage,
  PageToHostPasskeyMessage,
} from './ceremony-messages'
import {
  bytesEqual,
  credentialIdBytes,
  fromBase64Url,
  toBase64Url,
} from './encoding'
import { defaultRpId, isRpIdAllowedForOrigin } from './relying-party'

/**
 * Raised inside a ceremony to hand the request back to the browser's own WebAuthn: for passkeys on
 * a security key or another device, which the vault does not hold.
 */
class UseBrowserInstead extends Error {}

/** Raised inside a ceremony to answer the page with a WebAuthn error name. */
class CeremonyError extends Error {
  constructor(
    readonly domName:
      | 'NotAllowedError'
      | 'SecurityError'
      | 'NotSupportedError'
      | 'InvalidStateError'
      | 'UnknownError',
    message: string,
  ) {
    super(message)
  }
}

/**
 * Answers WebAuthn requests from pages with passkeys stored in Bitwarden.
 *
 * The page only asks. Everything that decides the outcome happens here: the origin comes from the
 * browser, the relying party id is checked against it, the user chooses (or declines) in VS Code's
 * own picker, and the client data is built here, so a page cannot obtain a signature for another
 * site or without the user's say.
 */
export class PasskeyController {
  /** The open ceremony, one at a time across all tabs, with its cancellation. */
  private active:
    { requestId: string; cancel: vscode.CancellationTokenSource } | undefined

  constructor(
    private readonly vault: Vault,
    private readonly vaultController: VaultController,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  onPasskeyMessage(payload: string, source: PageMessageSource): void {
    let message: PageToHostPasskeyMessage
    try {
      message = parsePasskeyMessage(payload)
    } catch (error) {
      this.log.warn(`Refused a malformed passkey request: ${String(error)}`)
      const requestId = readRequestId(payload)
      if (requestId) {
        void source.agent
          .resolvePasskey(source.contextUniqueId, requestId, {
            outcome: 'error',
            name: 'NotSupportedError',
            message: 'The passkey request could not be read.',
          })
          .catch(() => undefined)
      }
      return
    }

    if (message.kind === 'abort') {
      if (this.active?.requestId === message.requestId) {
        this.active.cancel.cancel()
      }
      return
    }
    void this.handle(message, source)
  }

  private async handle(
    message: Extract<PageToHostPasskeyMessage, { kind: 'create' | 'get' }>,
    source: PageMessageSource,
  ): Promise<void> {
    const answer = (response: HostToPagePasskeyMessage) =>
      source.agent
        .resolvePasskey(source.contextUniqueId, message.requestId, response)
        .catch((error: unknown) =>
          this.log.warn(`Could not answer the page: ${String(error)}`),
        )

    // Turned off, or a site the user excluded: the browser handles the request as if the
    // extension were not there.
    if (!settings.passkeysEnabled() || settings.isExcluded(source.url)) {
      await answer({ outcome: 'fallback' })
      return
    }
    if (this.active) {
      await answer({
        outcome: 'error',
        name: 'NotAllowedError',
        message: 'Another passkey request is already open.',
      })
      return
    }

    // Claimed before the first await, so two requests arriving together cannot both get through,
    // and an abort that arrives meanwhile still finds this one.
    const cancel = new vscode.CancellationTokenSource()
    this.active = { requestId: message.requestId, cancel }
    // The ceremony belongs to the document that asked; if it goes away, so does the ceremony.
    const stopWatching = source.agent.onContextGone((uniqueId) => {
      if (uniqueId === source.contextUniqueId) {
        cancel.cancel()
      }
    })
    try {
      // Like a browser, answer only the page the user is looking at: a background tab or an
      // unfocused document cannot open a picker that someone typing elsewhere might accept.
      const activeTab = source.agent.isActiveTab()
      const presence = await source.agent.userPresence(source.frameId)
      if (!activeTab || !presence.hasFocus) {
        this.log.info(
          `Refused a passkey request from ${source.origin}: active tab ${activeTab}, focused ${presence.hasFocus}, user activation ${presence.hasActivation}`,
        )
        throw new CeremonyError(
          'NotAllowedError',
          'The document is not focused.',
        )
      }

      const credential =
        message.kind === 'create'
          ? await this.create(message.options, source, cancel.token)
          : await this.get(message.options, source, cancel.token)
      await answer({ outcome: 'credential', credential })
    } catch (error) {
      if (error instanceof UseBrowserInstead) {
        await answer({ outcome: 'fallback' })
      } else if (error instanceof CeremonyError) {
        await answer({
          outcome: 'error',
          name: error.domName,
          message: error.message,
        })
      } else {
        this.log.error(`Passkey request failed: ${String(error)}`)
        void vscode.window.showErrorMessage(
          `Bitwarden passkey: ${error instanceof Error ? error.message : String(error)}`,
        )
        await answer({
          outcome: 'error',
          name: 'NotAllowedError',
          message: 'The passkey request failed.',
        })
      }
    } finally {
      stopWatching()
      cancel.dispose()
      this.active = undefined
    }
  }

  /**
   * Stops the ceremony unless the document that asked is still loaded at the same origin. Called
   * right before anything is saved or signed.
   */
  private assertStillThere(
    source: PageMessageSource,
    token: vscode.CancellationToken,
  ): void {
    if (
      token.isCancellationRequested ||
      !source.agent.isContextAlive(source.contextUniqueId) ||
      source.agent.currentOrigin(source.frameId) !== source.origin
    ) {
      throw new CeremonyError(
        'NotAllowedError',
        'The page changed or cancelled the request.',
      )
    }
  }

  /** Registration: make a passkey, save it to the chosen login (or a new one), and return the attestation. */
  private async create(
    options: CreateOptionsMessage,
    source: PageMessageSource,
    token: vscode.CancellationToken,
  ): Promise<CreatedCredentialMessage> {
    const origin = source.origin
    const rpId = this.checkRelyingParty(options.rp.id, source)

    const params = options.pubKeyCredParams
    if (
      params.length > 0 &&
      !params.some(
        (param) => param.type === 'public-key' && param.alg === ES256,
      )
    ) {
      throw new CeremonyError(
        'NotSupportedError',
        'Bitwarden passkeys use ES256, which this site does not accept.',
      )
    }

    await this.unlock(token)

    const choice = await this.pickSaveTarget(
      rpId,
      options.rp.name,
      options.user.name,
      origin,
      token,
    )
    if (choice === undefined) {
      throw new CeremonyError(
        'NotAllowedError',
        'The user did not save a passkey.',
      )
    }
    const target = choice.target

    // WebAuthn reports an already-registered account only after the user has consented, so a
    // page cannot probe which passkeys exist without the user's say.
    const excluded = (options.excludeCredentials ?? []).map((entry) =>
      fromBase64Url(entry.id),
    )
    const alreadySaved = this.vault.logins.find((item) => {
      const passkey = passkeyOf(item)
      return (
        passkey?.rpId.toLowerCase() === rpId &&
        excluded.some((id) => bytesEqual(id, safeCredentialId(passkey)))
      )
    })
    if (alreadySaved) {
      void vscode.window.showInformationMessage(
        `You already have a passkey for ${rpId} in "${alreadySaved.name}".`,
      )
      throw new CeremonyError(
        'InvalidStateError',
        'A passkey for this account already exists.',
      )
    }

    if (
      target !== 'new' &&
      requiresReprompt(target) &&
      !(await this.vaultController.verifyUser(
        `Save a passkey to ${target.name}`,
        false,
        token,
      ))
    ) {
      throw new CeremonyError('NotAllowedError', 'Verification was cancelled.')
    }

    const userVerified = await this.verifyIfNeeded(
      options.authenticatorSelection?.userVerification,
      `Save a passkey for ${rpId}`,
      token,
    )

    const selection = options.authenticatorSelection
    const discoverable =
      selection?.residentKey === 'required' ||
      selection?.residentKey === 'preferred' ||
      (selection?.residentKey === undefined &&
        selection?.requireResidentKey === true)
    const created = createPasskey(
      {
        rpId,
        rpName: options.rp.name,
        userHandle: options.user.id,
        userName: options.user.name,
        userDisplayName: options.user.displayName,
        discoverable,
      },
      userVerified,
    )

    this.assertStillThere(source, token)

    const saved =
      target === 'new'
        ? await this.vault.createLogin((item) => {
            // Named after the site the browser vouched for, not the name the page gave itself.
            item.name = rpId
            item.login = {
              ...item.login,
              uris: [{ match: null, uri: origin }],
              username: options.user.name || null,
              fido2Credentials: [created.stored],
            }
          })
        : await this.vault.updateItem(target.id, (item) => {
            item.login ??= {}
            // Bitwarden clients use one passkey per login; saving replaces any earlier one, but
            // only the one the user agreed to replace. One saved meanwhile on another device stays.
            const current = item.login.fido2Credentials?.[0]
            if (current && current.credentialId !== choice.replacing) {
              throw new Error(
                'A passkey was saved to this login on another device just now. Nothing was changed; try again.',
              )
            }
            item.login.fido2Credentials = [created.stored]
            item.login.username ||= options.user.name || null
          })
    this.vaultController.touch()
    vscode.window.setStatusBarMessage(
      `$(key) Passkey saved to "${saved.name}"`,
      8_000,
    )

    return {
      type: 'create',
      id: toBase64Url(created.credentialId),
      clientDataJSON: toBase64Url(
        buildClientDataJson('webauthn.create', options.challenge, origin),
      ),
      attestationObject: toBase64Url(created.attestationObject),
      authenticatorData: toBase64Url(created.authenticatorData),
      publicKey: toBase64Url(created.publicKeySpki),
      publicKeyAlgorithm: ES256,
      transports: ['internal', 'hybrid'],
      credProps: options.credProps ? { rk: discoverable } : undefined,
    }
  }

  /** Sign-in: the user picks one of the vault's passkeys for this site, and it signs the challenge. */
  private async get(
    options: GetOptionsMessage,
    source: PageMessageSource,
    token: vscode.CancellationToken,
  ): Promise<AssertedCredentialMessage> {
    const rpId = this.checkRelyingParty(options.rpId, source)
    await this.unlock(token)

    const allowed = (options.allowCredentials ?? []).map((entry) =>
      fromBase64Url(entry.id),
    )
    let candidates = this.findPasskeys(rpId, allowed)
    if (candidates.length === 0) {
      // A passkey saved on another device may not have synced yet.
      await this.vault
        .sync()
        .catch((error: unknown) =>
          this.log.warn(`Sync before sign-in failed: ${String(error)}`),
        )
      candidates = this.findPasskeys(rpId, allowed)
    }
    if (candidates.length === 0) {
      // Not in the vault: the passkey may be on a security key or another device.
      this.log.info(
        `No vault passkey for ${rpId}; handing the request to the browser.`,
      )
      throw new UseBrowserInstead()
    }

    const rows: PickItem<VaultItem | 'elsewhere'>[] = candidates
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((candidate) => ({
        label: `$(key) ${candidate.name}`,
        description: describeLogin(candidate),
        value: candidate,
      }))
    rows.push(
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      {
        label: '$(device-mobile) Use a security key or another device',
        value: 'elsewhere',
      },
    )
    const item = await pickOne(rows, {
      title: `Sign in to ${rpId} with a passkey`,
      placeholder: 'Choose a passkey, or press Escape to cancel',
      token,
    })
    if (!item) {
      throw new CeremonyError(
        'NotAllowedError',
        'The user cancelled the sign-in.',
      )
    }
    if (item === 'elsewhere') {
      throw new UseBrowserInstead()
    }
    if (
      requiresReprompt(item) &&
      !(await this.vaultController.verifyUser(
        `Sign in to ${rpId} with "${item.name}"`,
        false,
        token,
      ))
    ) {
      throw new CeremonyError('NotAllowedError', 'Verification was cancelled.')
    }
    const userVerified = await this.verifyIfNeeded(
      options.userVerification,
      `Sign in to ${rpId} with a passkey`,
      token,
    )

    this.assertStillThere(source, token)
    let passkey = passkeyOf(item)!
    let counter = passkeyCounter(passkey)
    if (counter > 0) {
      // A counting passkey must never repeat a value, so the new count is saved before signing.
      counter += 1
      const saved = await this.vault.updateItem(item.id, (fresh) => {
        const stored = fresh.login?.fido2Credentials?.[0]
        if (!stored || stored.credentialId !== passkey.credentialId) {
          throw new Error('The passkey changed on the server. Try again.')
        }
        counter = Math.max(counter, passkeyCounter(stored) + 1)
        stored.counter = String(counter)
      })
      passkey = passkeyOf(saved) ?? passkey
    }

    this.assertStillThere(source, token)

    const clientDataJson = buildClientDataJson(
      'webauthn.get',
      options.challenge,
      source.origin,
    )
    const assertion = signAssertion(
      passkey,
      clientDataJson,
      userVerified,
      counter,
    )
    this.vaultController.touch()

    return {
      type: 'get',
      id: toBase64Url(credentialIdBytes(passkey.credentialId)),
      clientDataJSON: toBase64Url(clientDataJson),
      authenticatorData: toBase64Url(assertion.authenticatorData),
      signature: toBase64Url(assertion.signature),
      userHandle: passkey.userHandle ?? null,
    }
  }

  /**
   * Checks where the request came from and returns the relying party id to use. Only top-level
   * pages may use passkeys here: Bitwarden's own extension is equally strict about frames.
   */
  private checkRelyingParty(
    requested: string | undefined,
    source: PageMessageSource,
  ): string {
    if (!source.isTopFrame) {
      throw new CeremonyError(
        'NotAllowedError',
        'Passkeys are only offered to the top-level page.',
      )
    }
    const rpId = (requested || defaultRpId(source.origin)).toLowerCase()
    if (!isRpIdAllowedForOrigin(rpId, source.origin)) {
      throw new CeremonyError(
        'SecurityError',
        `This page (${source.origin}) may not use passkeys for ${rpId}.`,
      )
    }
    return rpId
  }

  private async unlock(token: vscode.CancellationToken): Promise<void> {
    const unlocked = await this.vaultController.ensureUnlocked()
    if (!unlocked || token.isCancellationRequested) {
      throw new CeremonyError('NotAllowedError', 'The vault is locked.')
    }
  }

  /**
   * Checks the master password when the site requires user verification, reusing a recent check.
   * For "preferred" the flag is set only if the user was verified recently; it is never claimed
   * without a real check.
   */
  private async verifyIfNeeded(
    requirement: string | undefined,
    purpose: string,
    token: vscode.CancellationToken,
  ): Promise<boolean> {
    if (requirement === 'required') {
      if (!(await this.vaultController.verifyUser(purpose, true, token))) {
        throw new CeremonyError(
          'NotAllowedError',
          'Verification was cancelled.',
        )
      }
      return true
    }
    if (requirement === 'discouraged') {
      return false
    }
    return this.vaultController.hasRecentVerification()
  }

  /** Logins whose passkey belongs to the relying party, limited to the site's allow-list when it sent one. */
  private findPasskeys(rpId: string, allowed: Uint8Array[]): VaultItem[] {
    return this.vault.logins.filter((item) => {
      const passkey = passkeyOf(item)
      if (!passkey || passkey.rpId.toLowerCase() !== rpId) {
        return false
      }
      if (allowed.length === 0) {
        return isDiscoverable(passkey)
      }
      const id = safeCredentialId(passkey)
      return allowed.some((entry) => bytesEqual(entry, id))
    })
  }

  /**
   * Where to save a new passkey: a new login, or an existing login for the site. Titles name the
   * relying party id the browser vouched for; the name the page gives itself is only shown beside it.
   *
   * @returns The choice, with the id of the passkey the user agreed to replace, if any.
   */
  private async pickSaveTarget(
    rpId: string,
    pageSiteName: string,
    userName: string,
    origin: string,
    token: vscode.CancellationToken,
  ): Promise<{ target: VaultItem | 'new'; replacing?: string } | undefined> {
    const related = this.vault.logins
      .filter(
        (item) =>
          itemMatchesUrl(item, origin, settings.defaultUriMatch()) ||
          passkeyOf(item)?.rpId.toLowerCase() === rpId,
      )
      .sort((a, b) => a.name.localeCompare(b.name))

    const rows: PickItem<VaultItem | 'new' | 'elsewhere'>[] = [
      {
        label: '$(add) Save as a new login',
        description: userName,
        value: 'new',
      },
    ]
    if (related.length > 0) {
      rows.push({
        label: 'Add to an existing login',
        kind: vscode.QuickPickItemKind.Separator,
      })
      for (const item of related) {
        rows.push({
          label: item.name,
          description: describeLogin(item),
          detail: passkeyOf(item)
            ? '$(warning) Replaces the passkey already saved on this login'
            : undefined,
          value: item,
        })
      }
    }

    rows.push(
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      {
        label: '$(device-mobile) Save on a security key or another device',
        value: 'elsewhere',
      },
    )

    const choice = await pickOne(rows, {
      title: `Save a passkey for ${rpId}`,
      placeholder: `Account ${userName || '(no name)'} · the site calls itself "${pageSiteName}"`,
      token,
    })
    if (!choice) {
      return undefined
    }
    if (choice === 'new') {
      return { target: 'new' }
    }
    if (choice === 'elsewhere') {
      throw new UseBrowserInstead()
    }

    const existing = passkeyOf(choice)
    if (!existing) {
      return { target: choice }
    }
    const replace = await vscode.window.showWarningMessage(
      `"${choice.name}" already has a passkey. Replace it?`,
      {
        modal: true,
        detail:
          'The old passkey stops working for this login. Bitwarden keeps one passkey per login.',
      },
      'Replace',
    )
    return replace === 'Replace'
      ? { target: choice, replacing: existing.credentialId }
      : undefined
  }
}

/** A stored passkey's credential id bytes, or an empty array for a malformed id, which then matches nothing. */
function safeCredentialId(passkey: VaultPasskey): Uint8Array {
  try {
    return credentialIdBytes(passkey.credentialId)
  } catch {
    return new Uint8Array()
  }
}
