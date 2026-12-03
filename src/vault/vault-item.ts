/**
 * Shapes of vault items as the Bitwarden CLI prints and accepts them (`bw get item`, `bw edit item`).
 *
 * Only the fields this extension reads are typed. Items are always written back whole, with every
 * field the CLI returned, because an edit that leaves a field out clears it on the server: an item
 * saved without `login.fido2Credentials` loses its passkey.
 */

/** Bitwarden's item types. Only logins carry what this extension fills. */
export const ITEM_TYPE_LOGIN = 1

/** `reprompt` value that asks for the master password before the item is used. */
export const REPROMPT_PASSWORD = 1

/** Bitwarden's per-URI match setting; `null` means the account default. */
export enum UriMatchType {
  Domain = 0,
  Host = 1,
  StartsWith = 2,
  Exact = 3,
  RegularExpression = 4,
  Never = 5,
}

export interface VaultLoginUri {
  match: UriMatchType | null
  uri: string | null
}

/**
 * A passkey as Bitwarden stores it. Text fields as the CLI prints them: `counter` and
 * `discoverable` are strings, `keyValue` is a base64url PKCS#8 P-256 private key, and
 * `credentialId` is a GUID or `b64.` followed by base64url bytes.
 */
export interface VaultPasskey {
  credentialId: string
  keyType: string
  keyAlgorithm: string
  keyCurve: string
  keyValue: string
  rpId: string
  userHandle?: string | null
  userName?: string | null
  counter: string | number
  rpName?: string | null
  userDisplayName?: string | null
  discoverable: string | boolean
  creationDate: string | null
}

export interface VaultLogin {
  uris?: VaultLoginUri[] | null
  username?: string | null
  password?: string | null
  totp?: string | null
  fido2Credentials?: VaultPasskey[] | null
}

export interface VaultItem {
  id: string
  organizationId: string | null
  type: number
  name: string
  reprompt?: number
  deletedDate?: string | null
  login?: VaultLogin | null
  /** Everything else the CLI returned, preserved untouched when the item is written back. */
  [field: string]: unknown
}

/** The item's passkey, if it has one. Bitwarden clients use only the first. */
export function passkeyOf(item: VaultItem): VaultPasskey | undefined {
  return item.login?.fido2Credentials?.[0] ?? undefined
}

/** Whether the item asks for the master password again before use. */
export function requiresReprompt(item: VaultItem): boolean {
  return item.reprompt === REPROMPT_PASSWORD
}

/** Logins that are not in the trash. */
export function isActiveLogin(item: VaultItem): boolean {
  return (
    item.type === ITEM_TYPE_LOGIN && !item.deletedDate && item.login != null
  )
}

/** A one-line description for pickers: the username, or the passkey's user name. */
export function describeLogin(item: VaultItem): string {
  return item.login?.username || passkeyOf(item)?.userName || ''
}
