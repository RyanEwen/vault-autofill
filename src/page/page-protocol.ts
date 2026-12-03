/**
 * Names and message shapes shared by the scripts injected into pages and the extension that
 * injects them. Keep this file free of imports so it bundles into both sides.
 */

/** The isolated world the fill script runs in: the page's own scripts cannot see or call into it. */
export const AUTOFILL_WORLD = 'vault-autofill'

/** Binding the fill script uses to ask the extension for a fill. Exposed only in the isolated world. */
export const AUTOFILL_BINDING = '__vaultAutofillRequest'

/** Global, inside the isolated world, through which the extension drives the fill script. */
export const AUTOFILL_API = '__vaultAutofillApi'

/** Binding the passkey script uses to forward WebAuthn requests. The script removes it from the page's view as soon as it starts. */
export const PASSKEY_BINDING = '__vaultAutofillPasskey'

/** Global through which the extension answers the passkey script. */
export const PASSKEY_RESOLVER = '__vaultAutofillPasskeyResolve'

/** What a focused field is for. */
export type FieldKind = 'login' | 'totp'

/** Sent by the fill script when the user clicks the fill button in a field. */
export type AutofillRequestMessage =
  | { kind: 'open'; field: FieldKind }
  /** Sent once when the fill script starts, so the extension can send its options. */
  | { kind: 'ready' }

/** Options the extension sends the fill script. */
export interface AutofillOptions {
  /** Whether to show the fill button in fields: off by setting, or on an excluded site. */
  showButton: boolean
}

/** Values to fill; any left out are not touched. */
export interface FillValues {
  username?: string
  password?: string
  totp?: string
}

/** Which values found a field to go into. */
export interface FillResult {
  username: boolean
  password: boolean
  totp: boolean
}

/** What the frame looks like, for the fill command. */
export interface FrameFieldSummary {
  hasFocus: boolean
  focusedField: FieldKind | null
  hasLoginFields: boolean
  hasTotpField: boolean
}

/** The fill script's API, inside the isolated world. */
export interface AutofillApi {
  fill(values: FillValues): FillResult
  summary(): FrameFieldSummary
  setOptions(options: AutofillOptions): void
}
