import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { encodeCbor } from './cbor'
import { credentialIdBytes, guidToBytes } from './encoding'
import { isRpIdAllowedForOrigin } from './relying-party'

describe('isRpIdAllowedForOrigin', () => {
  it('allows the origin host and its registrable parent domains', () => {
    assert.equal(
      isRpIdAllowedForOrigin('example.com', 'https://example.com'),
      true,
    )
    assert.equal(
      isRpIdAllowedForOrigin('example.com', 'https://login.example.com'),
      true,
    )
    assert.equal(
      isRpIdAllowedForOrigin(
        'login.example.com',
        'https://login.example.com:8443',
      ),
      true,
    )
  })

  it('refuses other sites, look-alikes, suffixes, IPs and plain HTTP', () => {
    assert.equal(isRpIdAllowedForOrigin('bank.com', 'https://evil.com'), false)
    assert.equal(
      isRpIdAllowedForOrigin('example.com', 'https://notexample.com'),
      false,
    )
    assert.equal(
      isRpIdAllowedForOrigin(
        'accounts.example.com',
        'https://evilaccounts.example.com',
      ),
      false,
    )
    assert.equal(isRpIdAllowedForOrigin('com', 'https://example.com'), false)
    assert.equal(
      isRpIdAllowedForOrigin('github.io', 'https://someone.github.io'),
      false,
    )
    assert.equal(isRpIdAllowedForOrigin('10.0.0.1', 'https://10.0.0.1'), false)
    assert.equal(
      isRpIdAllowedForOrigin('example.com', 'http://example.com'),
      false,
    )
  })

  it('allows localhost for development only as itself', () => {
    assert.equal(
      isRpIdAllowedForOrigin('localhost', 'http://localhost:3000'),
      true,
    )
    assert.equal(
      isRpIdAllowedForOrigin('example.com', 'http://localhost:3000'),
      false,
    )
  })
})

describe('credential ids', () => {
  it('turns a Bitwarden GUID id into its bytes in written order', () => {
    assert.deepEqual(
      Buffer.from(guidToBytes('d548826e-79b4-db40-a3d8-11116f7e8349')).toString(
        'hex',
      ),
      'd548826e79b4db40a3d811116f7e8349',
    )
  })

  it('decodes imported ids stored as b64.', () => {
    assert.deepEqual([...credentialIdBytes('b64.AQID')], [1, 2, 3])
  })
})

describe('encodeCbor', () => {
  it('writes the canonical COSE key prefix Bitwarden writes by hand', () => {
    const key = encodeCbor(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(32)],
        [-3, new Uint8Array(32)],
      ]),
    )
    assert.deepEqual(
      [...key.subarray(0, 10)],
      [0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20],
    )
    assert.equal(key.byteLength, 77)
  })
})
