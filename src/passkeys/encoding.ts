/** Byte encodings shared by the passkey code. */

/** Unpadded base64url, the encoding WebAuthn and Bitwarden use for binary fields. */
export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    'base64url',
  )
}

/** Decodes base64url, accepting padding and plain base64 too. */
export function fromBase64Url(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64url'))
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A GUID's 16 bytes, in the order its hex digits are written. This is how Bitwarden turns a stored credential id into raw bytes. */
export function guidToBytes(guid: string): Uint8Array {
  if (!GUID.test(guid)) {
    throw new TypeError(`Not a GUID: ${guid}`)
  }
  return new Uint8Array(Buffer.from(guid.replaceAll('-', ''), 'hex'))
}

/**
 * The raw bytes of a credential id as Bitwarden stores it: a GUID for passkeys Bitwarden created,
 * or `b64.` and base64url for passkeys imported from elsewhere.
 */
export function credentialIdBytes(storedId: string): Uint8Array {
  if (storedId.startsWith('b64.')) {
    return fromBase64Url(storedId.slice(4))
  }
  return guidToBytes(storedId)
}

/** Whether two byte arrays hold the same bytes. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return (
    a.byteLength === b.byteLength &&
    a.every((value, index) => value === b[index])
  )
}
