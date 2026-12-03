import type * as vscode from 'vscode'

/** A CDP event as delivered to listeners. `sessionId` names the attached target it came from. */
export interface CdpEvent {
  method: string
  params: Record<string, unknown>
  sessionId: string | undefined
}

interface PendingRequest {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

/** The part of VS Code's `BrowserCDPSession` the client uses, so tests can supply a fake. */
export type CdpTransport = Pick<
  vscode.BrowserCDPSession,
  'sendMessage' | 'onDidReceiveMessage' | 'onDidClose' | 'close'
>

/**
 * Request and response bookkeeping over one browser tab's CDP session.
 *
 * VS Code's session is a bare message channel; this adds ids, awaitable results and event
 * listeners. Commands for an attached page carry its `sessionId` (flat mode).
 */
export class CdpClient {
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly listeners = new Set<(event: CdpEvent) => void>()
  private readonly closeListeners = new Set<() => void>()
  private readonly subscriptions: vscode.Disposable[]
  private closed = false

  constructor(private readonly transport: CdpTransport) {
    this.subscriptions = [
      transport.onDidReceiveMessage((message) => this.receive(message)),
      transport.onDidClose(() => this.handleClose()),
    ]
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** Sends a command and resolves with its result, or rejects with the protocol error. */
  send<T = Record<string, unknown>>(
    method: string,
    params: object = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('The browser tab has closed.'))
    }

    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
      })
      const message = sessionId
        ? { id, method, params, sessionId }
        : { id, method, params }
      Promise.resolve(this.transport.sendMessage(message)).catch(
        (error: unknown) => {
          this.pending.delete(id)
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }

  /** Listens to every event. Returns the unsubscribe function. */
  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Calls back once when the session closes, from either side. Returns the unsubscribe function. */
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  /** Closes the session and fails anything still waiting. */
  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose()
    }
    if (!this.closed) {
      void Promise.resolve(this.transport.close()).catch(() => undefined)
    }
    this.handleClose()
  }

  private receive(message: unknown): void {
    if (!message || typeof message !== 'object') {
      return
    }
    const data = message as {
      id?: number
      result?: unknown
      error?: { message?: string }
      method?: string
      params?: Record<string, unknown>
      sessionId?: string
    }

    if (typeof data.id === 'number') {
      const request = this.pending.get(data.id)
      if (!request) {
        return
      }
      this.pending.delete(data.id)
      if (data.error) {
        request.reject(new Error(data.error.message ?? 'CDP request failed'))
      } else {
        request.resolve(data.result ?? {})
      }
      return
    }

    if (typeof data.method === 'string') {
      const event: CdpEvent = {
        method: data.method,
        params: data.params ?? {},
        sessionId: data.sessionId,
      }
      for (const listener of this.listeners) {
        listener(event)
      }
    }
  }

  private handleClose(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    for (const request of this.pending.values()) {
      request.reject(new Error('The browser tab has closed.'))
    }
    this.pending.clear()
    this.listeners.clear()
    const closeListeners = [...this.closeListeners]
    this.closeListeners.clear()
    for (const listener of closeListeners) {
      listener()
    }
  }
}
