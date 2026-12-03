import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildZip } from './zip-fixture'
import { extractFile, ZipError } from './zip'

describe('extractFile', () => {
  it('reads a deflated or stored entry by name, ignoring folders', () => {
    const program = Buffer.from('#!/bin/sh\necho bw\n'.repeat(100))
    const archive = buildZip([
      { name: 'README.txt', data: Buffer.from('hi') },
      { name: 'dist/bw', data: program },
    ])
    assert.deepEqual(extractFile(archive, ['bw', 'bw.exe'], 1_000_000), program)
    const stored = buildZip([{ name: 'bw.exe', data: program, store: true }])
    assert.deepEqual(extractFile(stored, ['bw', 'bw.exe'], 1_000_000), program)
  })

  it('refuses missing entries, oversized entries and non-zips', () => {
    const archive = buildZip([{ name: 'other', data: Buffer.from('x') }])
    assert.throws(() => extractFile(archive, ['bw'], 100), ZipError)
    const big = buildZip([{ name: 'bw', data: Buffer.alloc(1000) }])
    assert.throws(() => extractFile(big, ['bw'], 100), ZipError)
    assert.throws(
      () =>
        extractFile(Buffer.from('not a zip at all, just text'), ['bw'], 100),
      ZipError,
    )
  })
})
