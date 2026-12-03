import * as vscode from 'vscode'

/** A picker row carrying the value it stands for. */
export interface PickItem<T> extends vscode.QuickPickItem {
  value?: T
}

/** Options for `pickOne`. */
export interface PickOptions {
  title: string
  placeholder?: string
  /** Closes the picker when cancelled, for example when the page abandons a passkey request. */
  token?: vscode.CancellationToken
  matchOnDescription?: boolean
  matchOnDetail?: boolean
}

/**
 * Shows a picker and resolves with the chosen row's value, or `undefined` when it is dismissed.
 * Rows without a value (separators, headings) cannot be chosen.
 */
export function pickOne<T>(
  items: PickItem<T>[],
  options: PickOptions,
): Promise<T | undefined> {
  if (options.token?.isCancellationRequested) {
    return Promise.resolve(undefined)
  }

  return new Promise((resolve) => {
    const picker = vscode.window.createQuickPick<PickItem<T>>()
    picker.title = options.title
    picker.placeholder = options.placeholder
    picker.items = items
    picker.matchOnDescription = options.matchOnDescription ?? true
    picker.matchOnDetail = options.matchOnDetail ?? false
    picker.ignoreFocusOut = true

    let settled = false
    const finish = (value: T | undefined) => {
      if (settled) {
        return
      }
      settled = true
      cancellation?.dispose()
      picker.dispose()
      resolve(value)
    }

    const cancellation = options.token?.onCancellationRequested(() =>
      finish(undefined),
    )
    picker.onDidAccept(() => {
      const chosen = picker.selectedItems[0]
      if (chosen?.value !== undefined) {
        finish(chosen.value)
      }
    })
    picker.onDidHide(() => finish(undefined))
    picker.show()
  })
}

/** Asks for the master password in a masked input box, checking it before the box closes. */
export function askMasterPassword(options: {
  title: string
  prompt: string
  /** Checks the password; resolves with an error message to show, or `undefined` when it was right. */
  check: (password: string) => Promise<string | undefined>
  token?: vscode.CancellationToken
}): Promise<boolean> {
  return new Promise((resolve) => {
    const box = vscode.window.createInputBox()
    box.title = options.title
    box.prompt = options.prompt
    box.password = true
    box.ignoreFocusOut = true

    let settled = false
    const finish = (ok: boolean) => {
      if (settled) {
        return
      }
      settled = true
      cancellation?.dispose()
      box.dispose()
      resolve(ok)
    }

    const cancellation = options.token?.onCancellationRequested(() =>
      finish(false),
    )
    box.onDidChangeValue(() => (box.validationMessage = undefined))
    box.onDidAccept(async () => {
      if (!box.value || box.busy) {
        return
      }
      box.busy = true
      box.enabled = false
      try {
        const problem = await options.check(box.value)
        if (problem === undefined) {
          finish(true)
          return
        }
        box.validationMessage = problem
        box.value = ''
      } catch (error) {
        box.validationMessage =
          error instanceof Error ? error.message : String(error)
      } finally {
        box.busy = false
        box.enabled = true
      }
    })
    box.onDidHide(() => finish(false))
    box.show()
  })
}
