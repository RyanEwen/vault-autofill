import { createHash } from 'node:crypto'
import {
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'

import { extractFile } from './zip'

/**
 * Provides the Bitwarden CLI without the user installing it: on first use, downloads Bitwarden's
 * official standalone build for this platform from their GitHub releases, checks it against a
 * SHA-256 fixed in this file, and unpacks it into the extension's storage.
 *
 * The version and checksums are pinned per extension release; `scripts/update-cli-pin.mjs`
 * rewrites them from GitHub's published digests. The "oss" builds contain only Bitwarden's
 * GPL-licensed code. Nothing is shipped inside the extension, which only downloads Bitwarden's own
 * release, exactly as a user following Bitwarden's instructions would.
 */

/** The pinned CLI release. Updated by scripts/update-cli-pin.mjs; do not edit by hand. */
export const CLI_PIN = {
  version: '2026.11.1',
  builds: {
    'linux-x64': {
      file: 'bw-oss-linux-2026.11.1.zip',
      sha256:
        '242d77fa741230cbc2f4972eecfc709c73e431cb46adfbd6dade1f367e5a5262',
    },
    'linux-arm64': {
      file: 'bw-oss-linux-arm64-2026.11.1.zip',
      sha256:
        '02682ca2198ebe10072e33e27964bf33a964c53910657a568ebcf419c3800f3f',
    },
    'darwin-x64': {
      file: 'bw-oss-macos-2026.11.1.zip',
      sha256:
        '4d56ee298ca49be6563afa49036ebb757173a54a5fb6fc706f331ed11302239b',
    },
    'darwin-arm64': {
      file: 'bw-oss-macos-arm64-2026.11.1.zip',
      sha256:
        'a004279bf2a36dc8dc5fa45407a42dd2743778898907c49a06e29606098f1978',
    },
    'win32-x64': {
      file: 'bw-oss-windows-2026.11.1.zip',
      sha256:
        '1d04494a8c87c3b33fa1e41f8efd5a0f1e71dbb588abe1fdaee29beed88f7976',
    },
  } as Record<string, { file: string; sha256: string }>,
}

/** The unpacked CLI is about 150 MB; anything far larger is not the expected file. */
const MAX_PROGRAM_BYTES = 400 * 1024 * 1024

/** Reports download progress: bytes so far and the expected total, when known. */
export type ProgressReporter = (
  received: number,
  total: number | undefined,
) => void

/** Raised when the CLI cannot be provided; the message says why, for the user. */
export class CliInstallError extends Error {}

/**
 * Finds or installs the pinned CLI under a folder the extension owns.
 *
 * @param root The extension's global storage folder.
 * The options swap the platform, `fetch` and pin for tests; the default `fetch` is the extension
 * host's, which follows VS Code's proxy settings.
 */
export class CliInstaller {
  private installing: Promise<string> | undefined

  private readonly platform: string
  private readonly arch: string
  private readonly fetchImpl: typeof fetch
  private readonly pin: typeof CLI_PIN

  constructor(
    private readonly root: string,
    options: {
      platform?: string
      arch?: string
      fetchImpl?: typeof fetch
      pin?: typeof CLI_PIN
    } = {},
  ) {
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.fetchImpl = options.fetchImpl ?? fetch
    this.pin = options.pin ?? CLI_PIN
  }

  /** Where the pinned CLI lives once installed. */
  get programPath(): string {
    return join(
      this.root,
      'bw-cli-program',
      this.pin.version,
      this.platform === 'win32' ? 'bw.exe' : 'bw',
    )
  }

  /** Whether the pinned CLI is already installed. */
  async isInstalled(): Promise<boolean> {
    return stat(this.programPath).then(
      (info) => info.isFile() && info.size > 0,
      () => false,
    )
  }

  /**
   * Returns the path to the pinned CLI, downloading and verifying it first if needed. Concurrent
   * callers share one download.
   *
   * @param onDownload Called once a download is actually needed, to show progress.
   * @throws CliInstallError when this platform has no build, the download fails, or the checksum differs.
   */
  async ensure(onDownload?: () => ProgressReporter): Promise<string> {
    if (await this.isInstalled()) {
      return this.programPath
    }
    this.installing ??= this.install(onDownload?.()).finally(
      () => (this.installing = undefined),
    )
    return this.installing
  }

  private async install(
    progress: ProgressReporter | undefined,
  ): Promise<string> {
    const build = this.pin.builds[this.buildKey()]
    if (!build) {
      throw new CliInstallError(
        `Bitwarden publishes no CLI for ${this.platform} ${this.arch}. Install it yourself and set vaultAutofill.cliPath.`,
      )
    }

    const url = `https://github.com/bitwarden/clients/releases/download/cli-v${this.pin.version}/${build.file}`
    const archive = await this.download(url, progress)

    // The download must be exactly the file this extension release pinned.
    const digest = createHash('sha256').update(archive).digest('hex')
    if (digest !== build.sha256) {
      throw new CliInstallError(
        `The downloaded Bitwarden CLI did not match its expected checksum, so it was not used.`,
      )
    }

    const program = extractFile(archive, ['bw', 'bw.exe'], MAX_PROGRAM_BYTES)

    // Write beside the target and rename, so a half-written program is never picked up.
    const folder = join(this.root, 'bw-cli-program', this.pin.version)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const partial = `${this.programPath}.partial`
    await writeFile(partial, program, { mode: 0o700 })
    if (this.platform !== 'win32') {
      await chmod(partial, 0o700)
    }
    await rename(partial, this.programPath)

    await this.removeOtherVersions()
    return this.programPath
  }

  private async download(
    url: string,
    progress: ProgressReporter | undefined,
  ): Promise<Buffer> {
    let response: Response
    try {
      response = await this.fetchImpl(url)
    } catch (error) {
      throw new CliInstallError(
        `Could not download the Bitwarden CLI from GitHub: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!response.ok || !response.body) {
      throw new CliInstallError(
        `Could not download the Bitwarden CLI from GitHub (HTTP ${response.status}).`,
      )
    }

    const total = Number(response.headers.get('content-length')) || undefined
    const chunks: Uint8Array[] = []
    let received = 0
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      chunks.push(chunk)
      received += chunk.byteLength
      progress?.(received, total)
    }
    return Buffer.concat(chunks)
  }

  /** Deletes CLI versions left by earlier extension releases. */
  private async removeOtherVersions(): Promise<void> {
    const parent = join(this.root, 'bw-cli-program')
    const entries = await readdir(parent).catch(() => [] as string[])
    for (const entry of entries) {
      if (entry !== this.pin.version) {
        await rm(join(parent, entry), { recursive: true, force: true }).catch(
          () => undefined,
        )
      }
    }
  }

  /** Windows on ARM runs the x64 build through emulation, as Bitwarden publishes no ARM build for it. */
  private buildKey(): string {
    const arch = this.platform === 'win32' ? 'x64' : this.arch
    return `${this.platform}-${arch}`
  }
}
