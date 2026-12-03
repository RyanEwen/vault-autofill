import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  InvalidPasskeyMessage,
  parsePasskeyMessage,
} from './ceremony-validation'

const challenge = 'A'.repeat(43)

describe('parsePasskeyMessage', () => {
  it('accepts the long challenges some sites send (Google)', () => {
    const message = parsePasskeyMessage(
      JSON.stringify({
        kind: 'get',
        requestId: 'r1',
        options: { rpId: 'google.com', challenge: 'A'.repeat(4000) },
      }),
    )
    assert.equal(message.kind, 'get')
  })

  it('accepts a well-formed sign-in request', () => {
    const message = parsePasskeyMessage(
      JSON.stringify({
        kind: 'get',
        requestId: 'abc-1',
        options: {
          rpId: 'example.com',
          challenge,
          allowCredentials: [{ id: 'AQID', type: 'public-key' }],
        },
      }),
    )
    assert.equal(message.kind, 'get')
  })

  it('accepts a well-formed creation request and keeps only known fields', () => {
    const message = parsePasskeyMessage(
      JSON.stringify({
        kind: 'create',
        requestId: 'r1',
        extra: 'ignored',
        options: {
          rp: { name: 'Example' },
          user: { id: 'AQID', name: 'ada', displayName: 'Ada', evil: true },
          challenge,
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        },
      }),
    )
    assert.equal(message.kind, 'create')
    assert.ok(message.kind === 'create' && !('evil' in message.options.user))
  })

  it('rejects wrong types, oversized values and bad encodings', () => {
    const bad = [
      'not json',
      JSON.stringify({
        kind: 'get',
        requestId: 'r1',
        options: { challenge: 42 },
      }),
      JSON.stringify({
        kind: 'get',
        requestId: 'r1',
        options: { challenge: '+'.repeat(43) },
      }),
      JSON.stringify({
        kind: 'get',
        requestId: '<script>',
        options: { challenge },
      }),
      JSON.stringify({
        kind: 'get',
        requestId: 'r1',
        options: { challenge, rpId: 'x'.repeat(300) },
      }),
      JSON.stringify({
        kind: 'create',
        requestId: 'r1',
        options: {
          rp: { name: 'x' },
          user: { id: 'A'.repeat(100), name: 'a', displayName: 'a' },
          challenge,
          pubKeyCredParams: [],
        },
      }),
      JSON.stringify({
        kind: 'create',
        requestId: 'r1',
        options: {
          rp: { name: 'x' },
          user: { id: 'AQ', name: 'a', displayName: 'a' },
          challenge,
          pubKeyCredParams: 'all',
        },
      }),
      JSON.stringify({
        kind: 'get',
        requestId: 'r1',
        options: {
          challenge,
          allowCredentials: Array(300).fill({ id: 'AQ', type: 'public-key' }),
        },
      }),
      JSON.stringify({ kind: 'steal', requestId: 'r1' }),
    ]
    for (const payload of bad) {
      assert.throws(
        () => parsePasskeyMessage(payload),
        InvalidPasskeyMessage,
        payload,
      )
    }
  })
})
