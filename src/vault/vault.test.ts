import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { BwCli, BwError, type ResolvedBwRunRequest } from './bw-cli'
import { Vault } from './vault'

const login = {
  id: 'a',
  organizationId: null,
  type: 1,
  name: 'Example',
  login: { username: 'ada' },
}

/**
 * A fake CLI: `handlers` answer by command; every request is recorded with the session key it
 * actually ran with.
 */
function fakeVault(
  handlers: Record<
    string,
    (request: ResolvedBwRunRequest) => Promise<string> | string
  >,
) {
  const calls: ResolvedBwRunRequest[] = []
  const cli = new BwCli(
    () => 'bw',
    undefined,
    async (request) => {
      calls.push(request)
      const handler = handlers[request.args[0]!]
      if (!handler) {
        throw new Error(`unexpected command ${request.args.join(' ')}`)
      }
      return handler(request)
    },
  )
  return { vault: new Vault(cli), calls }
}

describe('Vault', () => {
  it('unlocks from the local copy when the server cannot be reached', async () => {
    const { vault } = fakeVault({
      unlock: () => 'session-1',
      sync: () => {
        throw new BwError('getaddrinfo ENOTFOUND vault.example.com', 'failed')
      },
      list: () => JSON.stringify([login]),
    })

    const result = await vault.unlock('password')

    assert.equal(vault.state, 'unlocked')
    assert.equal(result.synced, false)
    assert.deepEqual(
      vault.logins.map((item) => item.id),
      ['a'],
    )
  })

  it('keeps nothing decrypted when it is locked while items are loading', async () => {
    let releaseList: (value: string) => void = () => undefined
    const { vault } = fakeVault({
      unlock: () => 'session-1',
      sync: () => '',
      list: () => new Promise<string>((resolve) => (releaseList = resolve)),
      lock: () => '',
    })

    const unlocking = vault.unlock('password')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const locking = vault.lock()
    releaseList(JSON.stringify([login]))
    await Promise.allSettled([unlocking, locking])

    assert.equal(vault.state, 'locked')
    assert.equal(vault.logins.length, 0)
  })

  it('runs queued commands with the session key current when they run', async () => {
    let unlocks = 0
    const { vault, calls } = fakeVault({
      unlock: () => `session-${++unlocks}`,
      sync: () => new Promise((resolve) => setTimeout(() => resolve(''), 5)),
      list: () => JSON.stringify([login]),
    })
    await vault.unlock('password')

    // A sync is queued, then a master-password check issues a new key before the sync's list runs.
    const syncing = vault.sync()
    await vault.verifyMasterPassword('password')
    await syncing

    const lastList = calls.filter((call) => call.args[0] === 'list').at(-1)
    assert.equal(lastList?.session, 'session-2')
  })

  it('resumes from a kept session key the CLI still accepts, and refuses a stale one', async () => {
    const { vault } = fakeVault({
      status: (request) =>
        JSON.stringify({
          status: request.session === 'kept' ? 'unlocked' : 'locked',
        }),
      sync: () => '',
      list: () => JSON.stringify([login]),
    })

    assert.equal(await vault.resume('stale'), false)
    assert.equal(vault.state, 'locked')
    assert.equal(vault.sessionKeyForStorage, undefined)

    assert.equal(await vault.resume('kept'), true)
    assert.equal(vault.state, 'unlocked')
    assert.equal(vault.logins.length, 1)
  })
})
