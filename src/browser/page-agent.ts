import {
  AUTOFILL_API,
  AUTOFILL_BINDING,
  AUTOFILL_WORLD,
  PASSKEY_BINDING,
  PASSKEY_RESOLVER,
  type AutofillOptions,
} from '../page/page-protocol'
import type { CdpClient, CdpEvent } from './cdp-client'
import {
  mentionsElectron,
  withoutElectron,
  type UserAgentMetadata,
  type UserAgentOverride,
} from './user-agent'

/** A frame as the browser reports it. */
export interface FrameInfo {
  frameId: string
  url: string
  parentId: string | undefined
}

/**
 * Where a message from a page came from, worked out from browser state, never from the message
 * itself. `contextUniqueId` names the exact document that asked: unlike numeric context ids it is
 * never reused, so an answer sent to it cannot land in a document the frame navigated to later.
 */
export interface PageMessageSource {
  agent: PageAgent
  contextUniqueId: string
  frameId: string
  /** The frame's URL when the message arrived, as the browser reported it. */
  url: string
  /** The frame's origin when the message arrived. */
  origin: string
  isTopFrame: boolean
}

/** Receives what the injected scripts send. */
export interface PageMessageHandlers {
  onAutofillMessage(payload: string, source: PageMessageSource): void
  onPasskeyMessage(payload: string, source: PageMessageSource): void
}

/** The injected scripts' source text. */
export interface PageScripts {
  autofill: string
  passkey: string
}

/** Per-page behaviour the extension decides; each is read whenever it is needed. */
export interface PageAgentOptions {
  /** Whether this page's tab is the one the user is looking at. Requests from other tabs are refused, so a background page cannot open a picker. */
  isActiveTab?: () => boolean
  /** Whether to present the browser to sites without its Electron token. */
  hideElectron?: () => boolean
  /** Whether the fill script should show its button on a page at this URL (off by setting, or an excluded site). */
  fillButtonFor?: (pageUrl: string) => boolean
}

/** Whether the user can see and is using the document, judged from the isolated world, which the page cannot fake. */
export interface UserPresence {
  hasFocus: boolean
  hasActivation: boolean
}

/** The fill script's start-up message, exactly as it sends it. */
const READY_MESSAGE = JSON.stringify({ kind: 'ready' })

interface ContextInfo {
  frameId: string
  world: 'main' | 'autofill' | 'other'
  uniqueId: string
}

/**
 * One attached page in a browser tab.
 *
 * Installs the bindings and scripts, and keeps its own record of frames and JavaScript contexts
 * from browser events. That record is what turns a binding call into a trustworthy origin: CDP
 * says which context called, and the context's frame URL comes from navigation events.
 */
export class PageAgent {
  private readonly frames = new Map<string, FrameInfo>()
  private readonly contexts = new Map<number, ContextInfo>()
  private readonly contextGoneListeners = new Set<(uniqueId: string) => void>()
  private mainFrameId: string | undefined
  private readonly unsubscribe: () => void
  /** The browser's own identity, read once before any override, so turning the override off restores it. */
  private originalIdentity: UserAgentOverride | undefined
  private identityOverridden = false

  readonly isActiveTab: () => boolean
  private readonly options: Required<PageAgentOptions>

  constructor(
    private readonly client: CdpClient,
    readonly sessionId: string,
    private readonly scripts: PageScripts,
    private readonly handlers: PageMessageHandlers,
    options: PageAgentOptions = {},
  ) {
    this.options = {
      isActiveTab: options.isActiveTab ?? (() => true),
      hideElectron: options.hideElectron ?? (() => false),
      fillButtonFor: options.fillButtonFor ?? (() => true),
    }
    this.isActiveTab = this.options.isActiveTab
    this.unsubscribe = client.onEvent((event) => {
      if (event.sessionId === sessionId) {
        this.handleEvent(event)
      }
    })
  }

  /** Installs bindings and scripts, then learns the current frames. Scripts also run in documents already loaded. */
  async start(): Promise<void> {
    await this.send('Runtime.addBinding', {
      name: AUTOFILL_BINDING,
      executionContextName: AUTOFILL_WORLD,
    })
    await this.send('Runtime.addBinding', { name: PASSKEY_BINDING })
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.applyIdentity().catch(() => undefined)

    const tree = await this.send<{ frameTree: FrameTreeNode }>(
      'Page.getFrameTree',
    )
    this.recordFrameTree(tree.frameTree, undefined)

    // Always injected; when passkeys are turned off the extension hands each request back to the browser.
    await this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: this.scripts.passkey,
      runImmediately: true,
    })
    await this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: this.scripts.autofill,
      worldName: AUTOFILL_WORLD,
      runImmediately: true,
    })
  }

  /**
   * Applies the identity setting: without Electron when `hideElectron` says so, otherwise the
   * browser's own. Safe to call again when the setting changes. Another tool that overrides the
   * user agent on this page (a browser automation bridge) replaces this until the next call.
   */
  async applyIdentity(): Promise<void> {
    this.originalIdentity ??= await this.readIdentity()
    const original = this.originalIdentity
    if (!original) {
      return
    }

    if (this.options.hideElectron()) {
      if (mentionsElectron(original.userAgent, original.userAgentMetadata)) {
        await this.send(
          'Emulation.setUserAgentOverride',
          withoutElectron(original.userAgent, original.userAgentMetadata),
        )
        this.identityOverridden = true
      }
    } else if (this.identityOverridden) {
      await this.send('Emulation.setUserAgentOverride', original)
      this.identityOverridden = false
    }
  }

  /** Reads the browser's identity, including client hints, from the page's main frame. */
  private async readIdentity(): Promise<UserAgentOverride | undefined> {
    const response = await this.send<{
      result?: {
        value?: { userAgent: string; metadata?: UserAgentMetadata }
      }
    }>('Runtime.evaluate', {
      expression: `(async () => ({
        userAgent: navigator.userAgent,
        metadata: navigator.userAgentData
          ? await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64'])
          : undefined,
      }))()`,
      returnByValue: true,
      awaitPromise: true,
    })
    const value = response.result?.value
    if (!value?.userAgent) {
      return undefined
    }
    return {
      userAgent: value.userAgent,
      userAgentMetadata: value.metadata && {
        brands: value.metadata.brands,
        fullVersionList: value.metadata.fullVersionList,
        platform: value.metadata.platform,
        platformVersion: value.metadata.platformVersion ?? '',
        architecture: value.metadata.architecture ?? '',
        model: value.metadata.model ?? '',
        mobile: value.metadata.mobile ?? false,
        bitness: value.metadata.bitness,
        wow64: value.metadata.wow64,
      },
    }
  }

  /** Sends every loaded fill script its options again, after the settings change. */
  async applyFillOptions(): Promise<void> {
    for (const context of this.contexts.values()) {
      const frame = this.frames.get(context.frameId)
      if (context.world === 'autofill' && frame) {
        await this.sendFillOptions(context.uniqueId, frame.url)
      }
    }
  }

  private async sendFillOptions(
    contextUniqueId: string,
    pageUrl: string,
  ): Promise<void> {
    const options: AutofillOptions = {
      showButton: this.options.fillButtonFor(pageUrl),
    }
    await this.callAutofill(
      contextUniqueId,
      `api.setOptions(${JSON.stringify(options)})`,
    ).catch(() => undefined)
  }

  /** The frame's current state, or `undefined` once it has gone. */
  frame(frameId: string): FrameInfo | undefined {
    return this.frames.get(frameId)
  }

  /** The frame's current origin, or `undefined` once it has gone or has no web origin. */
  currentOrigin(frameId: string): string | undefined {
    return originOf(this.frames.get(frameId)?.url)
  }

  /** Whether the document with this context is still loaded. */
  isContextAlive(uniqueId: string): boolean {
    return [...this.contexts.values()].some(
      (context) => context.uniqueId === uniqueId,
    )
  }

  /** Calls back when a document's context goes away (navigation, reload, frame removed). Returns the unsubscribe function. */
  onContextGone(listener: (uniqueId: string) => void): () => void {
    this.contextGoneListeners.add(listener)
    return () => this.contextGoneListeners.delete(listener)
  }

  /** Frames whose fill script has loaded, top frame first. */
  framesWithAutofill(): FrameInfo[] {
    const ids = new Set(
      [...this.contexts.values()]
        .filter((context) => context.world === 'autofill')
        .map((context) => context.frameId),
    )
    return [...this.frames.values()]
      .filter((frame) => ids.has(frame.frameId))
      .sort(
        (a, b) =>
          Number(b.frameId === this.mainFrameId) -
          Number(a.frameId === this.mainFrameId),
      )
  }

  /** The fill script's context in a frame's current document. */
  autofillContext(frameId: string): string | undefined {
    for (const context of this.contexts.values()) {
      if (context.frameId === frameId && context.world === 'autofill') {
        return context.uniqueId
      }
    }
    return undefined
  }

  /**
   * Calls the fill script's API in one document.
   *
   * @param contextUniqueId The fill script context to use; if that document has gone, the call fails rather than reaching a newer one.
   * @param call An expression over the API object `api`, such as `api.summary()`.
   */
  callAutofill<T>(
    contextUniqueId: string,
    call: string,
  ): Promise<T | undefined> {
    return this.evaluate<T>(
      contextUniqueId,
      `(api => ${call})(globalThis[${JSON.stringify(AUTOFILL_API)}])`,
    )
  }

  /** Checks focus and user activation in a frame, from its isolated world. */
  async userPresence(frameId: string): Promise<UserPresence> {
    const context = this.autofillContext(frameId)
    if (!context) {
      return { hasFocus: false, hasActivation: false }
    }
    const presence = await this.evaluate<UserPresence>(
      context,
      '({ hasFocus: document.hasFocus(), hasActivation: navigator.userActivation?.isActive === true })',
    ).catch(() => undefined)
    return presence ?? { hasFocus: false, hasActivation: false }
  }

  /** Sends the passkey script its answer, in the document that asked and nowhere else. */
  async resolvePasskey(
    contextUniqueId: string,
    requestId: string,
    message: unknown,
  ): Promise<void> {
    const expression = `globalThis[${JSON.stringify(PASSKEY_RESOLVER)}]?.(${JSON.stringify(requestId)}, ${JSON.stringify(message)})`
    await this.evaluate(contextUniqueId, expression)
  }

  dispose(): void {
    this.unsubscribe()
    for (const context of this.contexts.values()) {
      this.emitContextGone(context.uniqueId)
    }
    this.frames.clear()
    this.contexts.clear()
    this.contextGoneListeners.clear()
  }

  private async evaluate<T>(
    uniqueContextId: string,
    expression: string,
  ): Promise<T | undefined> {
    const response = await this.send<{
      result?: { value?: T }
      exceptionDetails?: { text?: string }
    }>('Runtime.evaluate', {
      expression,
      uniqueContextId,
      returnByValue: true,
      awaitPromise: true,
    })
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.text ?? 'Page script failed')
    }
    return response.result?.value
  }

  private send<T = Record<string, unknown>>(
    method: string,
    params: object = {},
  ): Promise<T> {
    return this.client.send<T>(method, params, this.sessionId)
  }

  private handleEvent(event: CdpEvent): void {
    const params = event.params
    switch (event.method) {
      case 'Page.frameNavigated': {
        const frame = params.frame as {
          id: string
          url: string
          urlFragment?: string
          parentId?: string
        }
        this.recordFrame(
          frame.id,
          frame.url + (frame.urlFragment ?? ''),
          frame.parentId,
        )
        break
      }
      case 'Page.navigatedWithinDocument': {
        const existing = this.frames.get(params.frameId as string)
        if (existing) {
          existing.url = params.url as string
        }
        break
      }
      case 'Page.frameDetached':
        this.frames.delete(params.frameId as string)
        break
      case 'Runtime.executionContextCreated': {
        const context = params.context as {
          id: number
          uniqueId: string
          name: string
          auxData?: { frameId?: string; isDefault?: boolean }
        }
        const frameId = context.auxData?.frameId
        if (!frameId || !context.uniqueId) {
          break
        }
        let world: ContextInfo['world'] = 'other'
        if (context.auxData?.isDefault) {
          world = 'main'
        } else if (context.name === AUTOFILL_WORLD) {
          world = 'autofill'
        }
        this.contexts.set(context.id, {
          frameId,
          world,
          uniqueId: context.uniqueId,
        })
        break
      }
      case 'Runtime.executionContextDestroyed': {
        const id = params.executionContextId as number
        const gone = this.contexts.get(id)
        this.contexts.delete(id)
        if (gone) {
          this.emitContextGone(gone.uniqueId)
        }
        break
      }
      case 'Runtime.executionContextsCleared': {
        const gone = [...this.contexts.values()]
        this.contexts.clear()
        for (const context of gone) {
          this.emitContextGone(context.uniqueId)
        }
        break
      }
      case 'Runtime.bindingCalled':
        this.dispatchBinding(
          params.name as string,
          params.payload as string,
          params.executionContextId as number,
        )
        break
    }
  }

  private emitContextGone(uniqueId: string): void {
    for (const listener of [...this.contextGoneListeners]) {
      listener(uniqueId)
    }
  }

  /** Routes a binding call after checking the calling context is the one that binding belongs to. */
  private dispatchBinding(
    name: string,
    payload: string,
    contextId: number,
  ): void {
    const context = this.contexts.get(contextId)
    const frame = context ? this.frames.get(context.frameId) : undefined
    const origin = originOf(frame?.url)
    if (!context || !frame || !origin) {
      return
    }

    const source: PageMessageSource = {
      agent: this,
      contextUniqueId: context.uniqueId,
      frameId: frame.frameId,
      url: frame.url,
      origin,
      isTopFrame: frame.frameId === this.mainFrameId,
    }

    if (name === AUTOFILL_BINDING && context.world === 'autofill') {
      // The fill script's start-up message is answered here: it only asks for its options.
      if (payload === READY_MESSAGE) {
        void this.sendFillOptions(context.uniqueId, frame.url)
        return
      }
      this.handlers.onAutofillMessage(payload, source)
    } else if (name === PASSKEY_BINDING && context.world === 'main') {
      this.handlers.onPasskeyMessage(payload, source)
    }
  }

  private recordFrameTree(
    node: FrameTreeNode,
    parentId: string | undefined,
  ): void {
    this.recordFrame(
      node.frame.id,
      node.frame.url + (node.frame.urlFragment ?? ''),
      parentId,
    )
    for (const child of node.childFrames ?? []) {
      this.recordFrameTree(child, node.frame.id)
    }
  }

  private recordFrame(
    frameId: string,
    url: string,
    parentId: string | undefined,
  ): void {
    this.frames.set(frameId, { frameId, url, parentId })
    if (!parentId) {
      this.mainFrameId = frameId
    }
  }
}

/** A URL's origin, or `undefined` for URLs without a web origin (`about:blank`, `data:`). */
function originOf(url: string | undefined): string | undefined {
  if (!url) {
    return undefined
  }
  try {
    const origin = new URL(url).origin
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
}

interface FrameTreeNode {
  frame: { id: string; url: string; urlFragment?: string }
  childFrames?: FrameTreeNode[]
}
