import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as vscode from 'vscode'

import { AutofillController } from './autofill/autofill-controller'
import { BrowserBridge } from './browser/browser-bridge'
import type { PageMessageHandlers } from './browser/page-agent'
import { PasskeyController } from './passkeys/passkey-controller'
import { settings, SETTINGS_SECTION } from './settings'
import { BwCli } from './vault/bw-cli'
import { CliInstaller } from './vault/cli-installer'
import { UnlockMemory } from './vault/unlock-memory'
import { Vault } from './vault/vault'
import { VaultController } from './vault/vault-controller'

/**
 * Wires the extension together: the CLI-backed vault and its controller, the browser bridge, and
 * the fill and passkey controllers that answer the scripts injected into pages.
 */
export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  const log = vscode.window.createOutputChannel('Bitwarden', { log: true })
  context.subscriptions.push(log)

  // The extension's own CLI data folder: its sign-in and session stay separate from any `bw` used in a terminal.
  const cliDataDir = join(context.globalStorageUri.fsPath, 'bw-cli')
  await mkdir(cliDataDir, { recursive: true, mode: 0o700 })
  // The user's own bw when vaultAutofill.cliPath is set; otherwise the extension's copy,
  // downloaded and verified on first use.
  const installer = new CliInstaller(context.globalStorageUri.fsPath)
  const cli = new BwCli(
    () => settings.cliPath() || provideCli(installer),
    cliDataDir,
  )
  const vault = new Vault(cli)
  const vaultController = new VaultController(
    vault,
    log,
    new UnlockMemory(context.secrets),
  )
  context.subscriptions.push(vaultController)

  // Controllers exist before the bridge starts, so a page message can never arrive first.
  let bridge: BrowserBridge | undefined
  const passkeys = new PasskeyController(vault, vaultController, log)
  const autofill = new AutofillController(
    vault,
    vaultController,
    () => bridge,
    log,
  )
  if (BrowserBridge.isAvailable()) {
    bridge = await startBridge(
      context,
      log,
      (payload, source) => autofill.onAutofillMessage(payload, source),
      (payload, source) => passkeys.onPasskeyMessage(payload, source),
    )
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('vaultAutofill.signIn', () =>
      vaultController.signIn(),
    ),
    vscode.commands.registerCommand('vaultAutofill.unlock', () =>
      vaultController.ensureUnlocked(),
    ),
    vscode.commands.registerCommand('vaultAutofill.lock', () =>
      vaultController.lock(),
    ),
    vscode.commands.registerCommand('vaultAutofill.sync', () =>
      vaultController.sync(),
    ),
    vscode.commands.registerCommand('vaultAutofill.fillLogin', () =>
      autofill.fillActivePage(),
    ),
    vscode.commands.registerCommand('vaultAutofill.openSettings', () =>
      vaultController.openSettings(),
    ),
    vscode.commands.registerCommand('vaultAutofill.showStatus', () =>
      vaultController.showStatus(),
    ),
  )

  void vaultController.initialize()
  if (!bridge) {
    void explainMissingBrowserApi(context)
  }
}

export function deactivate(): void {
  // Disposables registered on the context lock the vault and close browser sessions.
}

/**
 * Returns the extension's own copy of the Bitwarden CLI, downloading it first (with a progress
 * notification) when this is the first time.
 */
async function provideCli(installer: CliInstaller): Promise<string> {
  if (await installer.isInstalled()) {
    return installer.programPath
  }
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Bitwarden: downloading the Bitwarden CLI (once)',
    },
    (progress) => {
      let reported = 0
      return installer.ensure(() => (received, total) => {
        if (!total) {
          return
        }
        const percent = Math.floor((received / total) * 100)
        if (percent > reported) {
          progress.report({
            increment: percent - reported,
            message: `${Math.round(received / 1_048_576)} of ${Math.round(total / 1_048_576)} MB`,
          })
          reported = percent
        }
      })
    },
  )
}

/** Loads the page scripts and attaches to browser tabs. */
async function startBridge(
  context: vscode.ExtensionContext,
  log: vscode.LogOutputChannel,
  onAutofillMessage: PageMessageHandlers['onAutofillMessage'],
  onPasskeyMessage: PageMessageHandlers['onPasskeyMessage'],
): Promise<BrowserBridge> {
  const [autofill, passkey] = await Promise.all([
    readFile(context.asAbsolutePath('dist/page/autofill-world.js'), 'utf8'),
    readFile(context.asAbsolutePath('dist/page/passkey-shim.js'), 'utf8'),
  ])
  const bridge = new BrowserBridge(
    { autofill, passkey },
    { onAutofillMessage, onPasskeyMessage },
    log,
    {
      hideElectron: settings.hideElectronFromSites,
      fillButtonFor: (pageUrl: string) =>
        settings.showFillButton() && !settings.isExcluded(pageUrl),
    },
  )
  bridge.start()
  context.subscriptions.push(
    bridge,
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration(`${SETTINGS_SECTION}.hideElectronFromSites`)
      ) {
        void bridge.applyIdentity()
      }
      if (
        event.affectsConfiguration(`${SETTINGS_SECTION}.showFillButton`) ||
        event.affectsConfiguration(`${SETTINGS_SECTION}.excludedDomains`)
      ) {
        void bridge.applyFillButton()
      }
    }),
  )
  return bridge
}

/**
 * Explains, once per install, that VS Code must be told to grant this extension the browser API.
 * Without it the vault works but nothing reaches pages.
 */
async function explainMissingBrowserApi(
  context: vscode.ExtensionContext,
): Promise<void> {
  const key = 'explainedMissingBrowserApi'
  if (context.globalState.get<boolean>(key)) {
    return
  }
  await context.globalState.update(key, true)

  const id = context.extension.id
  const choice = await vscode.window.showWarningMessage(
    `Bitwarden cannot reach the integrated browser yet. VS Code only grants its browser API to extensions you name: add "${id}" to "enable-proposed-api" in your runtime arguments, then restart VS Code.`,
    'Open Runtime Arguments',
    'Copy Extension ID',
  )
  if (choice === 'Open Runtime Arguments') {
    await vscode.commands.executeCommand(
      'workbench.action.configureRuntimeArguments',
    )
  } else if (choice === 'Copy Extension ID') {
    await vscode.env.clipboard.writeText(id)
  }
}
