import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto'

import type { VaultPasskey } from '../vault/vault-item'
import { encodeCbor, type CborValue } from './cbor'
import { credentialIdBytes, fromBase64Url, toBase64Url } from './encoding'

/**
 * A software WebAuthn authenticator whose keys live in Bitwarden vault items.
 *
 * Written from the WebAuthn Level 3 specification and the passkey format Bitwarden stores, so the
 * passkeys it creates work in Bitwarden's own apps and the ones they create work here: ES256 on
 * P-256 only, a GUID credential id, a base64url PKCS#8 private key, and a signature counter of 0.
 */

/** COSE algorithm id for ECDSA with SHA-256 on P-256, the only algorithm Bitwarden passkeys use. */
export const ES256 = -7

/**
 * The authenticator model id (AAGUID). All zeros is the WebAuthn value for an authenticator that
 * does not identify its model, used with "none" attestation; this extension does not claim to be
 * any vendor's authenticator.
 */
const AAGUID = new Uint8Array(16)

const FLAG_USER_PRESENT = 0x01
const FLAG_USER_VERIFIED = 0x04
const FLAG_BACKUP_ELIGIBLE = 0x08
const FLAG_BACKED_UP = 0x10
const FLAG_ATTESTED_DATA = 0x40

/** Who the new passkey is for, from the relying party's creation options. */
export interface NewPasskeyRequest {
  rpId: string
  rpName: string | undefined
  /** The relying party's user handle, base64url. */
  userHandle: string
  userName: string | undefined
  userDisplayName: string | undefined
  discoverable: boolean
}

/** A new passkey: the record to store in the vault, and what goes back to the relying party. */
export interface CreatedPasskey {
  stored: VaultPasskey
  credentialId: Uint8Array
  authenticatorData: Uint8Array
  attestationObject: Uint8Array
  /** The public key as DER SubjectPublicKeyInfo, for `getPublicKey()`. */
  publicKeySpki: Uint8Array
}

/**
 * Generates a P-256 key pair and builds the passkey record plus its "none" attestation.
 *
 * @param userVerified Set only when the user really was verified (the master password was checked);
 *   the flag is a claim the relying party relies on.
 */
export function createPasskey(
  request: NewPasskeyRequest,
  userVerified: boolean,
  now = new Date(),
): CreatedPasskey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  })
  const credentialGuid = randomUUID()

  const stored: VaultPasskey = {
    credentialId: credentialGuid,
    keyType: 'public-key',
    keyAlgorithm: 'ECDSA',
    keyCurve: 'P-256',
    keyValue: toBase64Url(privateKey.export({ format: 'der', type: 'pkcs8' })),
    rpId: request.rpId,
    userHandle: request.userHandle,
    userName: request.userName ?? null,
    counter: '0',
    rpName: request.rpName ?? null,
    userDisplayName: request.userDisplayName ?? null,
    discoverable: String(request.discoverable),
    creationDate: now.toISOString(),
  }

  const credentialId = credentialIdBytes(credentialGuid)
  const authenticatorData = buildAuthenticatorData({
    rpId: request.rpId,
    userVerified,
    counter: 0,
    attested: { credentialId, coseKey: coseKeyFor(publicKey) },
  })
  const attestationObject = encodeCbor(
    new Map<string, CborValue>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authenticatorData],
    ]),
  )

  return {
    stored,
    credentialId,
    authenticatorData,
    attestationObject,
    publicKeySpki: new Uint8Array(
      publicKey.export({ format: 'der', type: 'spki' }),
    ),
  }
}

/** A sign-in signature and the data it covers. */
export interface Assertion {
  authenticatorData: Uint8Array
  signature: Uint8Array
}

/**
 * Signs a sign-in challenge with a stored passkey.
 *
 * @param clientDataJson The exact client data bytes sent to the relying party; their hash is signed.
 * @param counter The signature counter to report, already incremented by the caller when the stored one is above 0.
 * @throws Error when the stored key is not an ES256 P-256 key.
 */
export function signAssertion(
  passkey: VaultPasskey,
  clientDataJson: Uint8Array,
  userVerified: boolean,
  counter: number,
): Assertion {
  if (passkey.keyAlgorithm !== 'ECDSA' || passkey.keyCurve !== 'P-256') {
    throw new Error(
      `Unsupported passkey key type ${passkey.keyAlgorithm} ${passkey.keyCurve}`,
    )
  }

  const authenticatorData = buildAuthenticatorData({
    rpId: passkey.rpId,
    userVerified,
    counter,
  })
  const clientDataHash = createHash('sha256').update(clientDataJson).digest()
  const key = createPrivateKey({
    key: Buffer.from(fromBase64Url(passkey.keyValue)),
    format: 'der',
    type: 'pkcs8',
  })
  // WebAuthn expects an ASN.1 DER signature for ES256.
  const signature = sign(
    'sha256',
    Buffer.concat([authenticatorData, clientDataHash]),
    { key, dsaEncoding: 'der' },
  )

  return { authenticatorData, signature: new Uint8Array(signature) }
}

/** The stored counter as a number; Bitwarden writes it as text. */
export function passkeyCounter(passkey: VaultPasskey): number {
  const counter = Number(passkey.counter)
  return Number.isSafeInteger(counter) && counter >= 0 ? counter : 0
}

/** Whether a stored passkey is discoverable (usable without the site naming it first). */
export function isDiscoverable(passkey: VaultPasskey): boolean {
  return passkey.discoverable === true || passkey.discoverable === 'true'
}

/** Builds the client data JSON for a ceremony. Origin comes from the browser, never from the page. */
export function buildClientDataJson(
  type: 'webauthn.create' | 'webauthn.get',
  challenge: string,
  origin: string,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ type, challenge, origin, crossOrigin: false }),
  )
}

interface AuthenticatorDataParts {
  rpId: string
  userVerified: boolean
  counter: number
  attested?: { credentialId: Uint8Array; coseKey: Uint8Array }
}

/**
 * Authenticator data: SHA-256 of the rpId, flags, the 4-byte counter, and on creation the attested
 * credential data. Backup flags are set because the vault syncs passkeys between devices.
 */
function buildAuthenticatorData(parts: AuthenticatorDataParts): Uint8Array {
  const rpIdHash = createHash('sha256').update(parts.rpId, 'utf8').digest()

  let flags = FLAG_USER_PRESENT | FLAG_BACKUP_ELIGIBLE | FLAG_BACKED_UP
  if (parts.userVerified) {
    flags |= FLAG_USER_VERIFIED
  }
  if (parts.attested) {
    flags |= FLAG_ATTESTED_DATA
  }

  const counter = Buffer.alloc(4)
  counter.writeUInt32BE(parts.counter >>> 0)

  const pieces: Uint8Array[] = [rpIdHash, Uint8Array.of(flags), counter]
  if (parts.attested) {
    const idLength = Buffer.alloc(2)
    idLength.writeUInt16BE(parts.attested.credentialId.byteLength)
    pieces.push(
      AAGUID,
      idLength,
      parts.attested.credentialId,
      parts.attested.coseKey,
    )
  }
  return new Uint8Array(Buffer.concat(pieces))
}

/** The public key as a COSE_Key map: EC2 key type, ES256, P-256 curve, then x and y. */
function coseKeyFor(publicKey: KeyObject): Uint8Array {
  const jwk = publicKey.export({ format: 'jwk' })
  if (!jwk.x || !jwk.y) {
    throw new Error('Generated key has no EC coordinates')
  }
  return encodeCbor(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, ES256],
      [-1, 1],
      [-2, fromBase64Url(jwk.x)],
      [-3, fromBase64Url(jwk.y)],
    ]),
  )
}
