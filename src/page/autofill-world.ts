import {
  AUTOFILL_API,
  AUTOFILL_BINDING,
  type AutofillApi,
  type AutofillOptions,
  type FieldKind,
  type FillResult,
  type FillValues,
  type FrameFieldSummary,
} from './page-protocol'

/**
 * The fill script, injected into every frame's isolated world.
 *
 * It finds login and one-time-code fields, shows a small fill button in the focused one, and
 * fills values the extension sends after the user has picked a login in VS Code. It never sees
 * the vault: it only asks, and it only receives the one login the user chose. Running in an
 * isolated world, its functions, prototypes and the binding are out of the page's reach, so page
 * scripts cannot trigger a fill or patch the value setter.
 */
;(() => {
  const scope = globalThis as unknown as Record<string, unknown>
  if (scope[AUTOFILL_API]) {
    return
  }

  const TEXT_TYPES = new Set([
    '',
    'text',
    'email',
    'tel',
    'number',
    'password',
    'search',
    'url',
  ])
  const TOTP_HINT =
    /one[-_ ]?time|otp|totp|2fa|mfa|two[-_ ]?factor|verification[-_ ]?code|auth(entication)?[-_ ]?code|security[-_ ]?code|passcode/i
  const USERNAME_HINT = /user|e-?mail|login|account|identifier|phone|member/i
  const SEARCH_HINT = /search|query|captcha/i

  // Captured now, before any page script could replace them (it can't reach this world anyway).
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set

  /** Every input in the document, including inside open shadow roots. */
  function allInputs(
    root: Document | ShadowRoot = document,
  ): HTMLInputElement[] {
    const found: HTMLInputElement[] = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
    for (
      let node = walker.currentNode as Element | null;
      node;
      node = walker.nextNode() as Element | null
    ) {
      if (node instanceof HTMLInputElement) {
        found.push(node)
      }
      if (node.shadowRoot) {
        found.push(...allInputs(node.shadowRoot))
      }
    }
    return found
  }

  /** The element with focus, looking through open shadow roots. */
  function deepActiveElement(): Element | null {
    let active = document.activeElement
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement
    }
    return active
  }

  function isVisible(input: HTMLInputElement): boolean {
    if (input.type === 'hidden' || input.hidden) {
      return false
    }
    const style = getComputedStyle(input)
    if (
      style.visibility === 'hidden' ||
      style.display === 'none' ||
      Number(style.opacity) === 0
    ) {
      return false
    }
    const rect = input.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  function isFillable(input: HTMLInputElement): boolean {
    return (
      TEXT_TYPES.has(input.type) &&
      !input.disabled &&
      !input.readOnly &&
      isVisible(input)
    )
  }

  /** Text the page uses to describe a field: its name, id, placeholder, label and autocomplete hint. */
  function hintsOf(input: HTMLInputElement): string {
    const labels = Array.from(
      input.labels ?? [],
      (label) => label.textContent ?? '',
    )
    return [
      input.name,
      input.id,
      input.placeholder,
      input.getAttribute('aria-label'),
      input.autocomplete,
      ...labels,
    ].join(' ')
  }

  function isTotpField(input: HTMLInputElement): boolean {
    if (input.type === 'password') {
      return false
    }
    if (input.autocomplete === 'one-time-code') {
      return true
    }
    return TOTP_HINT.test(hintsOf(input))
  }

  function isUsernameField(input: HTMLInputElement): boolean {
    if (input.type === 'password' || isTotpField(input)) {
      return false
    }
    const hints = hintsOf(input)
    if (SEARCH_HINT.test(hints)) {
      return false
    }
    if (
      input.type === 'email' ||
      /\b(username|email)\b/.test(input.autocomplete)
    ) {
      return true
    }
    return USERNAME_HINT.test(hints)
  }

  /** What a field is for, or `null` when the fill button does not belong in it. */
  function kindOf(input: HTMLInputElement): FieldKind | null {
    if (!isFillable(input)) {
      return null
    }
    if (isTotpField(input)) {
      return 'totp'
    }
    if (input.type === 'password' || isUsernameField(input)) {
      return 'login'
    }
    // A plain text box directly before a password box is the username, whatever it is called.
    const fields = fieldsNear(input).filter(isFillable)
    const index = fields.indexOf(input)
    return fields[index + 1]?.type === 'password' ? 'login' : null
  }

  /** The inputs that belong with this one: its form's, or the whole document's when it has no form. */
  function fieldsNear(input: HTMLInputElement): HTMLInputElement[] {
    const form = input.form
    return form
      ? Array.from(form.elements).filter(
          (element): element is HTMLInputElement =>
            element instanceof HTMLInputElement,
        )
      : allInputs()
  }

  /** Sets a value the way typing does, so frameworks that watch input events see it. */
  function setValue(input: HTMLInputElement, value: string): void {
    input.focus({ preventScroll: true })
    if (valueSetter) {
      valueSetter.call(input, value)
    } else {
      input.value = value
    }
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  /** Picks the username and password boxes to fill, starting from the focused field when there is one. */
  function loginTargets(): {
    username: HTMLInputElement | undefined
    password: HTMLInputElement | undefined
  } {
    const focused = deepActiveElement()
    const anchor =
      focused instanceof HTMLInputElement && kindOf(focused) === 'login'
        ? focused
        : undefined
    const inputs = allInputs().filter(isFillable)
    const firstPassword = inputs.find((input) => input.type === 'password')
    const scopeFields = (
      anchor
        ? fieldsNear(anchor)
        : firstPassword
          ? fieldsNear(firstPassword)
          : inputs
    ).filter(isFillable)

    const password =
      anchor?.type === 'password'
        ? anchor
        : scopeFields.find((input) => input.type === 'password')

    let username: HTMLInputElement | undefined
    if (anchor && anchor.type !== 'password') {
      username = anchor
    } else {
      const passwordIndex = password
        ? scopeFields.indexOf(password)
        : scopeFields.length
      const before = scopeFields
        .slice(0, passwordIndex)
        .filter((input) => input.type !== 'password' && !isTotpField(input))
      // The nearest plain text box before the password, but never a search box or captcha.
      const plausible = before.filter(
        (input) => input.type !== 'search' && !SEARCH_HINT.test(hintsOf(input)),
      )
      username = plausible.reverse().find(isUsernameField) ?? plausible[0]
    }
    if (!username && !password) {
      username = inputs.find(isUsernameField)
    }
    return { username, password }
  }

  /**
   * One-time-code boxes: one field, or a row of single-character boxes.
   *
   * @param within When filling a login, only code fields beside it (its form) are used, so a
   *   code never lands in an unrelated box elsewhere on the page.
   */
  function totpTargets(within?: HTMLInputElement[]): HTMLInputElement[] {
    const inputs = (within ?? allInputs()).filter(isFillable)
    const focused = deepActiveElement()
    const single =
      focused instanceof HTMLInputElement && isTotpField(focused)
        ? focused
        : inputs.find(isTotpField)
    if (single && single.maxLength !== 1) {
      return [single]
    }
    const boxes = inputs.filter(
      (input) => input.maxLength === 1 && input.type !== 'password',
    )
    return boxes.length >= 4 ? boxes : single ? [single] : []
  }

  function fill(values: FillValues): FillResult {
    const result: FillResult = { username: false, password: false, totp: false }

    let loginScope: HTMLInputElement[] | undefined
    if (values.username !== undefined || values.password !== undefined) {
      const targets = loginTargets()
      const anchor = targets.password ?? targets.username
      // Without a form there is no safe boundary, so a login fill puts no code anywhere.
      loginScope = anchor?.form ? fieldsNear(anchor) : []
      if (values.username && targets.username) {
        setValue(targets.username, values.username)
        result.username = true
      }
      if (values.password && targets.password) {
        setValue(targets.password, values.password)
        result.password = true
      }
    }

    if (values.totp) {
      const boxes = totpTargets(loginScope)
      if (boxes.length === 1) {
        setValue(boxes[0]!, values.totp)
        result.totp = true
      } else if (boxes.length >= values.totp.length) {
        Array.from(values.totp).forEach((digit, index) =>
          setValue(boxes[index]!, digit),
        )
        result.totp = true
      }
    }

    return result
  }

  function summary(): FrameFieldSummary {
    const focused = deepActiveElement()
    const inputs = allInputs()
    return {
      hasFocus: document.hasFocus(),
      focusedField:
        focused instanceof HTMLInputElement ? kindOf(focused) : null,
      hasLoginFields: inputs.some((input) => kindOf(input) === 'login'),
      hasTotpField: inputs.some((input) => kindOf(input) === 'totp'),
    }
  }

  // --- The fill button shown inside the focused field ---

  const BUTTON_SIZE = 22
  let buttonHost: HTMLDivElement | undefined
  let buttonFor: HTMLInputElement | undefined
  let options: AutofillOptions = { showButton: false }
  let hideTimer: number | undefined

  function ensureButton(): HTMLDivElement {
    if (buttonHost) {
      return buttonHost
    }
    const host = document.createElement('div')
    host.style.cssText = `position:fixed;z-index:2147483647;width:${BUTTON_SIZE}px;height:${BUTTON_SIZE}px;display:none;`
    const root = host.attachShadow({ mode: 'closed' })
    const button = document.createElement('button')
    button.type = 'button'
    button.title = 'Fill from Bitwarden'
    button.setAttribute('aria-label', 'Fill from Bitwarden')
    button.style.cssText =
      'all:initial;box-sizing:border-box;width:100%;height:100%;display:grid;place-items:center;border-radius:4px;background:#175ddc;cursor:pointer;'
    // A plain shield outline; not Bitwarden's logo.
    button.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path fill="#fff" d="M8 1 2 3.5v4C2 11 4.6 14.1 8 15c3.4-.9 6-4 6-7.5v-4L8 1Zm0 1.6 4.5 1.9v3c0 2.7-1.9 5.2-4.5 6V2.6Z"/></svg>'
    // Keep focus in the field while the button is pressed.
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', (event) => {
      // Only a real click asks for a fill; a page's scripted click is ignored.
      if (!event.isTrusted || !buttonFor) {
        return
      }
      const field = kindOf(buttonFor)
      const send = scope[AUTOFILL_BINDING]
      if (field && typeof send === 'function') {
        send(JSON.stringify({ kind: 'open', field }))
      }
    })
    root.appendChild(button)
    document.documentElement.appendChild(host)
    buttonHost = host
    return host
  }

  function placeButton(): void {
    if (!buttonHost || !buttonFor || !buttonFor.isConnected) {
      hideButton()
      return
    }
    const rect = buttonFor.getBoundingClientRect()
    const size = Math.min(BUTTON_SIZE, Math.max(14, rect.height - 6))
    buttonHost.style.width = `${size}px`
    buttonHost.style.height = `${size}px`
    buttonHost.style.left = `${rect.right - size - 6}px`
    buttonHost.style.top = `${rect.top + (rect.height - size) / 2}px`
    buttonHost.style.display = 'block'
  }

  function hideButton(): void {
    buttonFor = undefined
    if (buttonHost) {
      buttonHost.style.display = 'none'
    }
  }

  document.addEventListener(
    'focusin',
    (event) => {
      const target = event.composedPath()[0]
      if (!(target instanceof HTMLInputElement) || !kindOf(target)) {
        return
      }
      window.clearTimeout(hideTimer)
      if (!options.showButton) {
        return
      }
      buttonFor = target
      ensureButton()
      placeButton()
    },
    true,
  )
  document.addEventListener(
    'focusout',
    () => {
      window.clearTimeout(hideTimer)
      hideTimer = window.setTimeout(() => {
        if (!(
          deepActiveElement() instanceof HTMLInputElement &&
          deepActiveElement() === buttonFor
        )) {
          hideButton()
        }
      }, 150)
    },
    true,
  )
  window.addEventListener('scroll', placeButton, true)
  window.addEventListener('resize', placeButton)

  function setOptions(next: AutofillOptions): void {
    options = { ...next }
    if (!options.showButton) {
      hideButton()
    }
  }

  const api: AutofillApi = Object.freeze({ fill, summary, setOptions })
  Object.defineProperty(scope, AUTOFILL_API, { value: api })

  // Ask for options; until they arrive the button stays hidden, so an excluded site never shows it.
  const send = scope[AUTOFILL_BINDING]
  if (typeof send === 'function') {
    send(JSON.stringify({ kind: 'ready' }))
  }
})()
