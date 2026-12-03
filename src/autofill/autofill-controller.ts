import * as vscode from 'vscode'

import type { BrowserBridge } from '../browser/browser-bridge'
import type { PageAgent, PageMessageSource } from '../browser/page-agent'
import type {
  AutofillRequestMessage,
  FieldKind,
  FillResult,
  FillValues,
  FrameFieldSummary,
} from '../page/page-protocol'
import { pickOne, type PickItem } from '../ui/pick'
import { settings } from '../settings'
import { itemMatchesUrl } from '../vault/uri-matching'
import type { Vault } from '../vault/vault'
import type { VaultController } from '../vault/vault-controller'
import {
  describeLogin,
  requiresReprompt,
  type VaultItem,
} from '../vault/vault-item'

/** The document a fill goes to, fixed when the fill was requested. */
interface FillTarget {
  page: PageAgent
  frameId: string
  /** The fill script's context in that document; a later document in the same frame has a different one. */
  contextUniqueId: string
  /** The frame's URL when the fill was requested, as the browser reported it. */
  url: string
}

/**
 * Filling logins and one-time codes into pages.
 *
 * A fill starts from the button in a page's field or from the Fill Login command. The user picks
 * the login in VS Code's own picker, so a page can ask but can never choose or receive a login on
 * its own. Matching uses the frame's URL as the browser reports it.
 */
export class AutofillController {
  private filling = false

  constructor(
    private readonly vault: Vault,
    private readonly vaultController: VaultController,
    private readonly bridge: () => BrowserBridge | undefined,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  /** Handles a click on the fill button in a page field. */
  onAutofillMessage(payload: string, source: PageMessageSource): void {
    let message: AutofillRequestMessage
    try {
      message = JSON.parse(payload) as AutofillRequestMessage
    } catch {
      return
    }
    if (
      message.kind !== 'open' ||
      (message.field !== 'login' && message.field !== 'totp')
    ) {
      return
    }
    const target: FillTarget = {
      page: source.agent,
      frameId: source.frameId,
      contextUniqueId: source.contextUniqueId,
      url: source.url,
    }
    void this.run(() => this.pickAndFill(target, message.field))
  }

  /** The Fill Login command: fills the focused frame of the active browser tab. */
  async fillActivePage(): Promise<void> {
    const bridge = this.bridge()
    if (!bridge) {
      void vscode.window.showWarningMessage(
        'Filling needs VS Code’s browser API for this extension. See the extension’s README to turn it on.',
      )
      return
    }
    const page = await bridge.activePage()
    if (!page) {
      void vscode.window.showInformationMessage(
        'Open a page in the integrated browser first.',
      )
      return
    }

    const target = await this.chooseFrame(page)
    if (!target) {
      void vscode.window.showInformationMessage(
        'This page is still loading. Try again in a moment.',
      )
      return
    }
    const field: FieldKind =
      target.summary.focusedField ??
      (target.summary.hasLoginFields || !target.summary.hasTotpField
        ? 'login'
        : 'totp')
    await this.run(() => this.pickAndFill(target.fill, field))
  }

  /** Runs one fill at a time, reporting failures instead of throwing into the event loop. */
  private async run(fill: () => Promise<void>): Promise<void> {
    if (this.filling) {
      return
    }
    this.filling = true
    try {
      await fill()
    } catch (error) {
      this.log.error(`Fill failed: ${String(error)}`)
      void vscode.window.showErrorMessage(
        `Bitwarden: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      this.filling = false
    }
  }

  /** The frame with focus, else the top frame, with a summary of its fields. */
  private async chooseFrame(
    page: PageAgent,
  ): Promise<{ fill: FillTarget; summary: FrameFieldSummary } | undefined> {
    let fallback: { fill: FillTarget; summary: FrameFieldSummary } | undefined
    for (const frame of page.framesWithAutofill()) {
      const contextUniqueId = page.autofillContext(frame.frameId)
      if (!contextUniqueId) {
        continue
      }
      const summary = await page
        .callAutofill<FrameFieldSummary>(contextUniqueId, 'api.summary()')
        .catch(() => undefined)
      if (!summary) {
        continue
      }
      const fill: FillTarget = {
        page,
        frameId: frame.frameId,
        contextUniqueId,
        url: frame.url,
      }
      if (summary.hasFocus && summary.focusedField) {
        return { fill, summary }
      }
      fallback ??= { fill, summary }
    }
    return fallback
  }

  /**
   * Lets the user pick a login and fills it into the one document that asked. Everything slow
   * (the picker, a master-password check, fetching the code) happens first; the fill itself is
   * addressed to that document's own context, so if the frame has navigated in the meantime the
   * fill fails instead of reaching the new page.
   */
  private async pickAndFill(
    target: FillTarget,
    field: FieldKind,
  ): Promise<void> {
    if (settings.isExcluded(target.url)) {
      void vscode.window.showInformationMessage(
        `${hostOf(target.url)} is in your excluded sites (vaultAutofill.excludedDomains), so nothing is filled there.`,
      )
      return
    }
    if (!(await this.vaultController.ensureUnlocked())) {
      return
    }

    const item = await this.pickLogin(target.url, field)
    if (!item) {
      return
    }
    if (
      requiresReprompt(item) &&
      !(await this.vaultController.verifyUser(`Fill ${item.name}`, false))
    ) {
      return
    }

    const totp = item.login?.totp ? await this.currentCode(item) : undefined
    const values: FillValues =
      field === 'totp'
        ? { totp }
        : {
            username: item.login?.username ?? undefined,
            password: item.login?.password ?? undefined,
            totp,
          }

    // Last check before anything leaves the extension: same document, same site.
    const stillThere =
      target.page.isContextAlive(target.contextUniqueId) &&
      target.page.currentOrigin(target.frameId) === originOf(target.url)
    const result = stillThere
      ? await target.page
          .callAutofill<FillResult>(
            target.contextUniqueId,
            `api.fill(${JSON.stringify(values)})`,
          )
          .catch(() => undefined)
      : undefined
    if (!stillThere || result === undefined) {
      void vscode.window.showWarningMessage(
        'The page changed while you were choosing, so nothing was filled.',
      )
      return
    }
    this.vaultController.touch()

    if (!result.username && !result.password && !result.totp) {
      void vscode.window.showWarningMessage(
        'No field to fill was found on this page.',
      )
      return
    }
    if (totp && !result.totp) {
      await this.offerCode(totp)
    }
  }

  /** Lets the user choose a login: those saved for this page first, then any login after a warning. */
  private async pickLogin(
    pageUrl: string,
    field: FieldKind,
  ): Promise<VaultItem | undefined> {
    const usable = this.vault.logins.filter((item) =>
      field === 'totp'
        ? Boolean(item.login?.totp)
        : Boolean(item.login?.username || item.login?.password),
    )
    const matching = usable
      .filter((item) =>
        itemMatchesUrl(item, pageUrl, settings.defaultUriMatch()),
      )
      .sort(byName)
    const host = hostOf(pageUrl)

    type Choice = { item: VaultItem } | { searchAll: true }
    const rows: PickItem<Choice>[] = matching.map((item) => ({
      label: item.name,
      description: describeLogin(item),
      value: { item },
    }))
    if (matching.length > 0) {
      rows.push({ label: '', kind: vscode.QuickPickItemKind.Separator })
    }
    rows.push({
      label: '$(search) Search all logins…',
      value: { searchAll: true },
    })

    const choice = await pickOne(rows, {
      title:
        field === 'totp'
          ? `One-time code for ${host}`
          : `Fill login on ${host}`,
      placeholder:
        matching.length > 0
          ? 'Choose a login'
          : `No logins are saved for ${host}`,
    })
    if (!choice) {
      return undefined
    }
    if ('item' in choice) {
      return choice.item
    }

    const others = usable.sort(byName)
    const picked = await pickOne(
      others.map((item) => ({
        label: item.name,
        description: describeLogin(item),
        detail: item.login?.uris?.[0]?.uri ?? undefined,
        value: item,
      })),
      {
        title: 'Fill a login from any site',
        placeholder: 'Search by name, username or website',
        matchOnDetail: true,
      },
    )
    if (
      !picked ||
      itemMatchesUrl(picked, pageUrl, settings.defaultUriMatch())
    ) {
      return picked
    }

    const proceed = await vscode.window.showWarningMessage(
      `"${picked.name}" is not saved for ${host}. Fill it anyway?`,
      {
        modal: true,
        detail: 'Only fill a login into a site you trust with it.',
      },
      'Fill',
    )
    return proceed === 'Fill' ? picked : undefined
  }

  /** The item's current code, or `undefined` with a warning when the CLI refuses (for example without Premium). */
  private async currentCode(item: VaultItem): Promise<string | undefined> {
    try {
      return await this.vault.getTotp(item.id)
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Bitwarden could not produce a one-time code for ${item.name}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }

  /**
   * Copies a code the page had no field for, so it is ready for the next page, and clears it after
   * `clearClipboardSeconds` (if it is still on the clipboard; `0` leaves it).
   */
  private async offerCode(code: string): Promise<void> {
    if (!settings.copyTotpAfterFill()) {
      return
    }
    await vscode.env.clipboard.writeText(code)
    vscode.window.setStatusBarMessage('$(key) One-time code copied', 5_000)
    const seconds = settings.clearClipboardSeconds()
    if (seconds > 0) {
      setTimeout(async () => {
        if ((await vscode.env.clipboard.readText()) === code) {
          await vscode.env.clipboard.writeText('')
        }
      }, seconds * 1000)
    }
  }
}

function byName(a: VaultItem, b: VaultItem): number {
  return a.name.localeCompare(b.name)
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
