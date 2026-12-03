/**
 * A stand-in for the `vscode` module, just large enough to run the extension's controllers
 * outside VS Code. Pickers and prompts answer themselves through `globalThis.browserCheck`, which
 * the check script sets before each step.
 */

const answers = () => globalThis.browserCheck ?? {}

class Emitter {
  listeners = new Set()
  event = (listener) => {
    this.listeners.add(listener)
    return { dispose: () => this.listeners.delete(listener) }
  }
  fire(value) {
    for (const listener of [...this.listeners]) {
      listener(value)
    }
  }
}

export class CancellationTokenSource {
  #emitter = new Emitter()
  token = {
    isCancellationRequested: false,
    onCancellationRequested: this.#emitter.event,
  }
  cancel() {
    this.token.isCancellationRequested = true
    this.#emitter.fire()
  }
  dispose() {}
}

export const QuickPickItemKind = { Separator: -1, Default: 0 }
export const StatusBarAlignment = { Left: 1, Right: 2 }
export const ProgressLocation = { Window: 10 }

/** Records what the extension showed, so the check can assert on it. */
// Shared through globalThis: the extension code and the check may load this module as separate instances.
export const shown = (globalThis.browserCheckShown ??= [])

function quickPick() {
  const accept = new Emitter()
  const hide = new Emitter()
  const picker = {
    items: [],
    selectedItems: [],
    onDidAccept: accept.event,
    onDidHide: hide.event,
    show() {
      shown.push({
        type: 'pick',
        title: picker.title,
        items: picker.items.map((item) => item.label),
      })
      setTimeout(() => {
        const choose =
          answers().pick ??
          ((items) => items.find((item) => item.value !== undefined))
        const chosen = choose(picker.items, picker.title)
        if (!chosen) {
          hide.fire()
          return
        }
        picker.selectedItems = [chosen]
        accept.fire()
      }, 10)
    },
    dispose() {},
  }
  return picker
}

function inputBox() {
  const accept = new Emitter()
  const hide = new Emitter()
  const change = new Emitter()
  const box = {
    value: '',
    onDidAccept: accept.event,
    onDidHide: hide.event,
    onDidChangeValue: change.event,
    show() {
      shown.push({ type: 'input', title: box.title, prompt: box.prompt })
      setTimeout(async () => {
        const password = answers().password
        if (password === undefined) {
          hide.fire()
          return
        }
        box.value = password
        await accept.fire()
      }, 10)
    },
    dispose() {},
  }
  return box
}

const message =
  (type) =>
  async (text, ...rest) => {
    shown.push({ type, text })
    const options = rest.filter((entry) => typeof entry === 'string')
    return answers().message?.(text, options)
  }

export const window = {
  createQuickPick: quickPick,
  createInputBox: inputBox,
  showQuickPick: async (items) => items.find((item) => item.action),
  showInformationMessage: message('info'),
  showWarningMessage: message('warning'),
  showErrorMessage: message('error'),
  setStatusBarMessage: (text) => {
    shown.push({ type: 'status', text })
    return { dispose() {} }
  },
  createStatusBarItem: () => ({ show() {}, dispose() {} }),
  withProgress: (_options, task) => task(),
  createTerminal: () => ({ show() {}, sendText() {} }),
}

export const workspace = {
  getConfiguration: () => ({
    get: (key, fallback) => (answers().settings ?? {})[key] ?? fallback,
  }),
  onDidChangeConfiguration: () => ({ dispose() {} }),
}

let clipboard = ''
export const env = {
  clipboard: {
    readText: async () => clipboard,
    writeText: async (text) => {
      clipboard = text
    },
  },
  openExternal: async () => true,
}

export const commands = { executeCommand: async () => undefined }
export const Uri = { parse: (value) => ({ toString: () => value }) }
