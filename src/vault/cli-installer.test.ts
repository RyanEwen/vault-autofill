import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { CliInstallError, CliInstaller } from './cli-installer'
import { buildZip } from './zip-fixture'

const program = Buffer.from('pretend bw program')
const archive = buildZip([{ name: 'bw', data: program }])
const pinFor = (sha256: string) => ({
  version: '1.2.3',
  builds: { 'linux-x64': { file: 'bw-oss-linux-1.2.3.zip', sha256 } },
})

/** A fetch that serves the archive once and counts requests. */
function serve(body: Buffer) {
  const requests: string[] = []
  const fetchImpl = (async (url: string) => {
    requests.push(url)
    return new Response(new Uint8Array(body), {
      headers: { 'content-length': String(body.length) },
    })
  }) as unknown as typeof fetch
  return { fetchImpl, requests }
}

describe('CliInstaller', () => {
  it('downloads the pinned build once, verifies it and installs the program', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-installer-'))
    const { fetchImpl, requests } = serve(archive)
    const sha = createHash('sha256').update(archive).digest('hex')
    const installer = new CliInstaller(root, {
      platform: 'linux',
      arch: 'x64',
      fetchImpl,
      pin: pinFor(sha),
    })

    const [first, second] = await Promise.all([
      installer.ensure(),
      installer.ensure(),
    ])
    assert.equal(first, second)
    assert.deepEqual(await readFile(first), program)
    assert.equal((await stat(first)).mode & 0o777, 0o700)
    assert.deepEqual(requests, [
      'https://github.com/bitwarden/clients/releases/download/cli-v1.2.3/bw-oss-linux-1.2.3.zip',
    ])

    await installer.ensure()
    assert.equal(requests.length, 1, 'an installed CLI is not downloaded again')
  })

  it('refuses a download whose checksum differs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-installer-'))
    const { fetchImpl } = serve(archive)
    const installer = new CliInstaller(root, {
      platform: 'linux',
      arch: 'x64',
      fetchImpl,
      pin: pinFor('0'.repeat(64)),
    })
    await assert.rejects(installer.ensure(), CliInstallError)
    assert.equal(await installer.isInstalled(), false)
  })

  it('explains when Bitwarden publishes no build for the platform', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-installer-'))
    const installer = new CliInstaller(root, {
      platform: 'freebsd',
      arch: 'x64',
      fetchImpl: serve(archive).fetchImpl,
      pin: pinFor(''),
    })
    await assert.rejects(installer.ensure(), /no CLI for freebsd/)
  })
})
