import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { BwCli, classifyBwError, type ResolvedBwRunRequest } from './bw-cli'

describe('classifyBwError', () => {
  it('recognises the CLI and server messages the extension reacts to', () => {
    const cases: [string, string][] = [
      ['You are not logged in.', 'unauthenticated'],
      ['Invalid master password.', 'invalidPassword'],
      ['Username or password is incorrect. Try again.', 'invalidPassword'],
      ['Vault is locked.', 'locked'],
      ['Code is required.', 'twoFactorRequired'],
      ['Login failed. No provider selected.', 'twoFactorRequired'],
      ['client_id or client_secret is incorrect. Try again.', 'invalidApiKey'],
      ['Invalid client_id', 'invalidApiKey'],
      ['Incorrect client_secret', 'invalidApiKey'],
      [
        'The client copy of this cipher is out of date. Resync the client and try again.',
        'outOfDate',
      ],
      [
        "'bw' is not recognized as an internal or external command,",
        'notFound',
      ],
      ['The system cannot find the path specified.', 'notFound'],
      ['Something else went wrong.', 'failed'],
    ]
    for (const [message, kind] of cases) {
      assert.equal(classifyBwError(message), kind, message)
    }
  })
})

describe('BwCli', () => {
  it('runs one command at a time, even when an earlier one fails', async () => {
    const order: string[] = []
    let running = 0
    const cli = new BwCli(
      () => 'bw',
      undefined,
      async (request: ResolvedBwRunRequest) => {
        running += 1
        assert.equal(running, 1, 'two CLI runs overlapped')
        order.push(request.args[0]!)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running -= 1
        if (request.args[0] === 'fail') {
          throw new Error('failed')
        }
        return request.args[0]!
      },
    )

    const results = await Promise.allSettled([
      cli.run({ args: ['a'] }),
      cli.run({ args: ['fail'] }),
      cli.run({ args: ['b'] }),
    ])
    assert.deepEqual(order, ['a', 'fail', 'b'])
    assert.deepEqual(
      results.map((result) => result.status),
      ['fulfilled', 'rejected', 'fulfilled'],
    )
  })
})
