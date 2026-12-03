import * as vscode from 'vscode'

import { CdpClient } from './cdp-client'
import {
  PageAgent,
  type PageAgentOptions,
  type PageMessageHandlers,
  type PageScripts,
} from './page-agent'

/** How long to wait before attaching again to a tab whose session closed. */
const RECONNECT_DELAY_MS = 1_000

interface TabConnection {
  client: CdpClient
  pages: Map<string, PageAgent>
}

/**
 * Attaches to every integrated browser tab through VS Code's proposed `browser` API and keeps a
 * `PageAgent` for each page in it.
 *
 * The API is only available when VS Code was started with this extension named in
 * `enable-proposed-api`; `isAvailable` says whether it is.
 */
export class BrowserBridge implements vscode.Disposable {
  private readonly connections = new Map<
    vscode.BrowserTab,
    Promise<TabConnection | undefined>
  >()
  private readonly subscriptions: vscode.Disposable[] = []
  private disposed = false

  constructor(
    private readonly scripts: PageScripts,
    private readonly handlers: PageMessageHandlers,
    private readonly log: vscode.LogOutputChannel,
    private readonly options: Pick<
      PageAgentOptions,
      'hideElectron' | 'fillButtonFor'
    > = {},
  ) {}

  /** Re-sends the fill button setting to every attached page, after the setting changes. */
  async applyFillButton(): Promise<void> {
    for (const connection of this.connections.values()) {
      const current = await connection
      for (const page of current?.pages.values() ?? []) {
        await page.applyFillOptions()
      }
    }
  }

  /** Re-applies the identity setting to every attached page, after the setting changes. */
  async applyIdentity(): Promise<void> {
    for (const connection of this.connections.values()) {
      const current = await connection
      for (const page of current?.pages.values() ?? []) {
        await page
          .applyIdentity()
          .catch((error: unknown) =>
            this.log.warn(
              `Could not update a page's browser identity: ${String(error)}`,
            ),
          )
      }
    }
  }

  /** Whether VS Code granted the `browser` API proposal to this extension. */
  static isAvailable(): boolean {
    try {
      return Array.isArray(vscode.window.browserTabs)
    } catch {
      return false
    }
  }

  /** Connects to open tabs and watches for new ones. */
  start(): void {
    for (const tab of vscode.window.browserTabs) {
      this.connect(tab)
    }
    this.subscriptions.push(
      vscode.window.onDidOpenBrowserTab((tab) => this.connect(tab)),
      vscode.window.onDidCloseBrowserTab((tab) => this.disconnect(tab)),
    )
  }

  /** The main page of the active browser tab, if one is active and attached. */
  async activePage(): Promise<PageAgent | undefined> {
    const tab = vscode.window.activeBrowserTab
    if (!tab) {
      return undefined
    }
    const connection = await (this.connections.get(tab) ?? this.connect(tab))
    return connection ? [...connection.pages.values()][0] : undefined
  }

  dispose(): void {
    this.disposed = true
    for (const subscription of this.subscriptions) {
      subscription.dispose()
    }
    for (const tab of [...this.connections.keys()]) {
      void this.disconnect(tab)
    }
  }

  private connect(tab: vscode.BrowserTab): Promise<TabConnection | undefined> {
    const existing = this.connections.get(tab)
    if (existing) {
      return existing
    }
    const connection: Promise<TabConnection | undefined> = this.open(
      tab,
      () => connection,
    ).catch((error: unknown) => {
      this.log.warn(
        `Could not attach to browser tab ${tab.url}: ${String(error)}`,
      )
      this.connections.delete(tab)
      return undefined
    })
    this.connections.set(tab, connection)
    return connection
  }

  /** Opens a CDP session for the tab and attaches to its pages as they appear. */
  private async open(
    tab: vscode.BrowserTab,
    self: () => Promise<TabConnection | undefined>,
  ): Promise<TabConnection> {
    const client = new CdpClient(await tab.startCDPSession())
    const connection: TabConnection = { client, pages: new Map() }

    client.onEvent((event) => {
      if (event.method === 'Target.attachedToTarget') {
        const info = event.params as {
          sessionId: string
          targetInfo: { type: string; url: string }
        }
        if (info.targetInfo.type === 'page') {
          void this.attachPage(
            tab,
            connection,
            info.sessionId,
            info.targetInfo.url,
          )
        }
      } else if (event.method === 'Target.detachedFromTarget') {
        const sessionId = event.params.sessionId as string
        connection.pages.get(sessionId)?.dispose()
        connection.pages.delete(sessionId)
      }
    })

    // VS Code can end a session without closing the tab (for example when the editor moves to
    // another window). Drop the dead connection and attach again once, shortly after.
    client.onClose(() => {
      const current = self()
      if (this.connections.get(tab) !== current) {
        return
      }
      for (const page of connection.pages.values()) {
        page.dispose()
      }
      this.connections.delete(tab)
      if (!this.disposed) {
        setTimeout(() => {
          if (!this.disposed && vscode.window.browserTabs.includes(tab)) {
            void this.connect(tab)
          }
        }, RECONNECT_DELAY_MS)
      }
    })

    await client.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    this.log.info(`Attached to browser tab ${tab.url}`)
    return connection
  }

  private async attachPage(
    tab: vscode.BrowserTab,
    connection: TabConnection,
    sessionId: string,
    url: string,
  ): Promise<void> {
    const agent = new PageAgent(
      connection.client,
      sessionId,
      this.scripts,
      this.handlers,
      {
        ...this.options,
        // VS Code keeps one object per tab, so identity says whether this tab is the active one.
        // Right after the extension host starts VS Code may not have reported the active tab yet;
        // an unknown answer is no objection, and the page's own focus check still applies.
        isActiveTab: () => {
          const active = vscode.window.activeBrowserTab
          return active === undefined || active === tab
        },
      },
    )
    connection.pages.set(sessionId, agent)
    try {
      await agent.start()
    } catch (error) {
      this.log.warn(`Could not prepare page ${url}: ${String(error)}`)
    }
  }

  private async disconnect(tab: vscode.BrowserTab): Promise<void> {
    const connection = await this.connections.get(tab)
    this.connections.delete(tab)
    if (!connection) {
      return
    }
    for (const page of connection.pages.values()) {
      page.dispose()
    }
    connection.client.dispose()
  }
}
