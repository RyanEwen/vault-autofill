import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { UnlockMemory } from './unlock-memory'

/** A secret store that counts writes and deletes. */
function fakeSecrets() {
  const values = new Map<string, string>()
  const counts = { store: 0, delete: 0 }
  const secrets = {
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => {
      counts.store += 1
      values.set(key, value)
    },
    delete: async (key: string) => {
      counts.delete += 1
      values.delete(key)
    },
  }
  return { secrets: secrets as never, values, counts }
}

describe('UnlockMemory', () => {
  it('stores a key once, recalls it in a later run, and clears it', async () => {
    const store = fakeSecrets()
    const memory = new UnlockMemory(store.secrets)
    await memory.remember('key-1')
    await memory.remember('key-1')
    assert.equal(store.counts.store, 1)

    const nextRun = new UnlockMemory(store.secrets)
    assert.equal(await nextRun.recall(), 'key-1')

    await nextRun.forget()
    await nextRun.forget()
    assert.equal(store.counts.delete, 1)
    assert.equal(store.values.size, 0)
  })
})
