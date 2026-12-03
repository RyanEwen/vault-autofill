import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'

import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'

import {
  buildClientDataJson,
  createPasskey,
  ES256,
  isDiscoverable,
  passkeyCounter,
  signAssertion,
} from './authenticator'
import { credentialIdBytes, toBase64Url } from './encoding'

const origin = 'https://login.example.com'
const rpId = 'example.com'

/** Registers a passkey the way the extension does, and verifies it with an independent WebAuthn server library. */
async function registerVerified(userVerified: boolean) {
  const challenge = toBase64Url(randomBytes(32))
  const created = createPasskey(
    {
      rpId,
      rpName: 'Example',
      userHandle: toBase64Url(randomBytes(16)),
      userName: 'ada',
      userDisplayName: 'Ada',
      discoverable: true,
    },
    userVerified,
  )
  const clientDataJSON = buildClientDataJson(
    'webauthn.create',
    challenge,
    origin,
  )
  const id = toBase64Url(created.credentialId)

  const verification = await verifyRegistrationResponse({
    response: {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: toBase64Url(clientDataJSON),
        attestationObject: toBase64Url(created.attestationObject),
        authenticatorData: toBase64Url(created.authenticatorData),
        publicKey: toBase64Url(created.publicKeySpki),
        publicKeyAlgorithm: ES256,
        transports: ['internal', 'hybrid'],
      },
    },
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpId,
    requireUserVerification: false,
  })
  return { created, verification }
}

describe('createPasskey', () => {
  it('produces an attestation an independent WebAuthn verifier accepts', async () => {
    const { created, verification } = await registerVerified(true)

    assert.equal(verification.verified, true)
    const info = verification.registrationInfo
    assert.ok(info)
    assert.equal(info.credential.id, toBase64Url(created.credentialId))
    assert.equal(info.credential.counter, 0)
    assert.equal(info.userVerified, true)
    assert.equal(info.credentialBackedUp, true)
    assert.equal(info.aaguid, '00000000-0000-0000-0000-000000000000')
  })

  it('stores the passkey in the format Bitwarden writes', () => {
    const { stored, credentialId } = createPasskey(
      {
        rpId,
        rpName: undefined,
        userHandle: 'AQID',
        userName: undefined,
        userDisplayName: undefined,
        discoverable: false,
      },
      false,
    )

    assert.match(stored.credentialId, /^[0-9a-f-]{36}$/)
    assert.deepEqual(credentialIdBytes(stored.credentialId), credentialId)
    assert.equal(stored.keyAlgorithm, 'ECDSA')
    assert.equal(stored.keyCurve, 'P-256')
    assert.equal(stored.counter, '0')
    assert.equal(stored.discoverable, 'false')
    assert.equal(isDiscoverable(stored), false)
  })

  it('does not claim user verification unless the caller verified the user', async () => {
    const { verification } = await registerVerified(false)
    assert.equal(verification.registrationInfo?.userVerified, false)
  })
})

describe('signAssertion', () => {
  it('signs a sign-in that verifies against the registered public key', async () => {
    const { created, verification } = await registerVerified(false)
    const credential = verification.registrationInfo!.credential
    const challenge = toBase64Url(randomBytes(32))
    const clientDataJSON = buildClientDataJson(
      'webauthn.get',
      challenge,
      origin,
    )

    const assertion = signAssertion(created.stored, clientDataJSON, true, 0)

    const result = await verifyAuthenticationResponse({
      response: {
        id: credential.id,
        rawId: credential.id,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: toBase64Url(clientDataJSON),
          authenticatorData: toBase64Url(assertion.authenticatorData),
          signature: toBase64Url(assertion.signature),
          userHandle: created.stored.userHandle ?? undefined,
        },
      },
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      credential,
      requireUserVerification: true,
    })

    assert.equal(result.verified, true)
    assert.equal(result.authenticationInfo.userVerified, true)
  })

  it('signs with a passkey another Bitwarden client created (WebCrypto PKCS#8 key, b64 id)', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )
    const pkcs8 = new Uint8Array(
      await crypto.subtle.exportKey('pkcs8', pair.privateKey),
    )
    const stored = {
      credentialId: `b64.${toBase64Url(randomBytes(20))}`,
      keyType: 'public-key',
      keyAlgorithm: 'ECDSA',
      keyCurve: 'P-256',
      keyValue: toBase64Url(pkcs8),
      rpId,
      counter: '7',
      discoverable: 'true',
      creationDate: null,
    }
    const clientDataJSON = buildClientDataJson('webauthn.get', 'abc', origin)

    const { signature, authenticatorData } = signAssertion(
      stored,
      clientDataJSON,
      false,
      passkeyCounter(stored) + 1,
    )

    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new Uint8Array(clientDataJSON)),
    )
    const signed = new Uint8Array([...authenticatorData, ...digest])
    const p1363 = new Uint8Array(derToP1363(signature))
    assert.equal(
      await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.publicKey,
        p1363,
        signed,
      ),
      true,
    )
    assert.equal(
      Buffer.from(authenticatorData.subarray(33, 37)).readUInt32BE(),
      8,
    )
  })
})

/** Converts a DER ECDSA signature to the fixed-width form WebCrypto verifies. */
function derToP1363(der: Uint8Array): Uint8Array {
  const out = new Uint8Array(64)
  let offset = 2
  for (const position of [0, 32]) {
    const length = der[offset + 1]!
    const value = der.subarray(offset + 2, offset + 2 + length)
    const trimmed = value.subarray(Math.max(0, value.length - 32))
    out.set(trimmed, position + 32 - trimmed.length)
    offset += 2 + length
  }
  return out
}
