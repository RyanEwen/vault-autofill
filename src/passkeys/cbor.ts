/**
 * The small part of CBOR (RFC 8949) a passkey's attestation needs: maps, byte strings, text and
 * integers, written in CTAP2 canonical form. Map keys are written in the order given, so callers
 * pass them already sorted (integers ascending, then shorter text first).
 */

export type CborValue = number | string | Uint8Array | CborMap
export type CborMap = Map<number | string, CborValue>

const MAJOR_UNSIGNED = 0
const MAJOR_NEGATIVE = 1
const MAJOR_BYTES = 2
const MAJOR_TEXT = 3
const MAJOR_MAP = 5

/** Encodes one value. */
export function encodeCbor(value: CborValue): Uint8Array {
  const chunks: Uint8Array[] = []
  writeValue(value, chunks)
  return new Uint8Array(Buffer.concat(chunks))
}

function writeValue(value: CborValue, chunks: Uint8Array[]): void {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`CBOR integers only: ${value}`)
    }
    if (value >= 0) {
      chunks.push(head(MAJOR_UNSIGNED, value))
    } else {
      chunks.push(head(MAJOR_NEGATIVE, -1 - value))
    }
    return
  }

  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value)
    chunks.push(head(MAJOR_TEXT, bytes.byteLength), bytes)
    return
  }

  if (value instanceof Uint8Array) {
    chunks.push(head(MAJOR_BYTES, value.byteLength), value)
    return
  }

  chunks.push(head(MAJOR_MAP, value.size))
  for (const [key, entry] of value) {
    writeValue(key, chunks)
    writeValue(entry, chunks)
  }
}

/** The initial byte and length argument, using the shortest form as canonical CBOR requires. */
function head(major: number, length: number): Uint8Array {
  const type = major << 5
  if (length < 24) {
    return Uint8Array.of(type | length)
  }
  if (length < 0x100) {
    return Uint8Array.of(type | 24, length)
  }
  if (length < 0x10000) {
    return Uint8Array.of(type | 25, length >> 8, length & 0xff)
  }
  if (length < 0x100000000) {
    const bytes = new Uint8Array(5)
    bytes[0] = type | 26
    new DataView(bytes.buffer).setUint32(1, length)
    return bytes
  }
  throw new RangeError('CBOR length too large for a passkey attestation')
}
