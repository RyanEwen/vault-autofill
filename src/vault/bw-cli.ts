import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

/** The kinds of CLI failure the rest of the extension reacts to differently. */
export type BwErrorKind =
  | 'notFound'
  | 'unauthenticated'
  | 'locked'
  | 'invalidPassword'
  | 'outOfDate'
  | 'twoFactorRequired'
  | 'invalidApiKey'
  | 'failed'

/** A failed `bw` run, classified so callers can tell "locked" from "wrong password" from anything else. */
export class BwError extends Error {
  constructor(
    message: string,
    readonly kind: BwErrorKind,
  ) {
    super(message)
    this.name = 'BwError'
  }
}

/** One invocation of the Bitwarden CLI. */
export interface BwRunRequest {
  /** Arguments after `bw`. Never put a secret here: arguments are visible to every process on the machine. */
  args: string[]
  /**
   * Session key for an unlocked vault, passed through the environment rather than the command
   * line. A function is called when the command actually runs, so a command queued behind a
   * re-unlock uses the new key rather than the one current when it was queued.
   */
  session?: string | (() => string | undefined)
  /** Text written to the CLI's standard input (encoded item JSON for `create` and `edit`). */
  input?: string
  /** Extra environment variables, such as `BW_PASSWORD` for `unlock --passwordenv`. */
  env?: Record<string, string>
}

/** A request whose session key has been looked up, as the runner receives it. */
export type ResolvedBwRunRequest = Omit<BwRunRequest, 'session'> & {
  session?: string
}

/** Runs the CLI and returns its standard output. Swappable so tests can fake the CLI. */
export type BwRunner = (request: ResolvedBwRunRequest) => Promise<string>

/** Arguments are fixed command words, flags and item ids; anything else is refused before a shell sees it. */
const SAFE_ARGUMENT = /^[\w@:./+-]+$/

/**
 * Runs `bw` commands one at a time.
 *
 * The CLI keeps its state in one data file, so overlapping runs can trample each other; every call
 * is queued behind the previous one. Secrets travel only through the environment and standard
 * input, never through arguments.
 */
export class BwCli {
  private queue: Promise<unknown> = Promise.resolve()

  /**
   * @param resolveCliPath Returns the path to `bw`, read on every run so a settings change applies at
   *   at once. It may install the CLI first, so it can be slow the first time.
   * @param dataDir The CLI's own data folder for this extension (`BITWARDENCLI_APPDATA_DIR`). Keeping it apart from
   *   the default folder means the extension's sign-in and session never replace those of `bw` used in a terminal.
   * @param runner Starts the process; defaults to spawning the real CLI.
   */
  constructor(
    private readonly resolveCliPath: () => string | Promise<string>,
    readonly dataDir: string | undefined = undefined,
    private readonly runner: BwRunner = async (request) => {
      let cliPath: string
      try {
        cliPath = await this.resolveCliPath()
      } catch (error) {
        // The CLI could not be provided (for example, its download failed).
        throw new BwError(
          error instanceof Error ? error.message : String(error),
          'notFound',
        )
      }
      return spawnBw(cliPath, request, this.dataDir)
    },
  ) {}

  /** Queues one CLI run and resolves with its trimmed standard output. */
  run(request: BwRunRequest): Promise<string> {
    const start = () =>
      this.runner({
        ...request,
        session:
          typeof request.session === 'function'
            ? request.session()
            : request.session,
      })
    const next = this.queue.then(start, start)
    this.queue = next.catch(() => undefined)
    return next
  }

  /** Runs a command whose output is JSON and parses it. */
  async runJson<T>(request: BwRunRequest): Promise<T> {
    const output = await this.run(request)
    try {
      return JSON.parse(output) as T
    } catch {
      throw new BwError(
        `The Bitwarden CLI returned output that is not JSON for "bw ${request.args[0] ?? ''}".`,
        'failed',
      )
    }
  }
}

/**
 * Spawns the real CLI.
 *
 * On Windows `bw` is usually a `.cmd` shim from npm, which only a shell can start, so the shell is
 * used there; the argument check keeps that safe.
 */
function spawnBw(
  cliPath: string,
  request: ResolvedBwRunRequest,
  dataDir: string | undefined,
): Promise<string> {
  for (const argument of request.args) {
    if (!SAFE_ARGUMENT.test(argument)) {
      return Promise.reject(
        new BwError(
          `Refusing to pass an unexpected argument to the Bitwarden CLI: ${argument}`,
          'failed',
        ),
      )
    }
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BW_NOINTERACTION: 'true',
    ...(dataDir ? { BITWARDENCLI_APPDATA_DIR: dataDir } : {}),
    NODE_NO_WARNINGS: '1',
    ...request.env,
  }
  if (request.session) {
    env.BW_SESSION = request.session
  } else {
    delete env.BW_SESSION
  }

  return new Promise((resolve, reject) => {
    const isWindows = process.platform === 'win32'
    const child = spawn(isWindows ? `"${cliPath}"` : cliPath, request.args, {
      env,
      // A fixed, user-owned working folder: with a shell on Windows, a bare "bw" is looked up in
      // the current folder first, which must not be one a workspace controls.
      cwd: homedir(),
      shell: isWindows,
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    child.stdout
      .setEncoding('utf8')
      .on('data', (chunk: string) => (stdout += chunk))
    child.stderr
      .setEncoding('utf8')
      .on('data', (chunk: string) => (stderr += chunk))

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(
          new BwError(
            `The Bitwarden CLI was not found at "${cliPath}". Install it, or set vaultAutofill.cliPath.`,
            'notFound',
          ),
        )
        return
      }
      reject(new BwError(error.message, 'failed'))
    })

    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim())
        return
      }
      // The CLI reports most errors on stdout, some on stderr; use whichever has text.
      const message =
        (stderr.trim() || stdout.trim() || `bw exited with code ${code}`).split(
          '\n',
        )[0] ?? ''
      const kind = classifyBwError(message)
      reject(
        new BwError(
          kind === 'notFound'
            ? `The Bitwarden CLI was not found at "${cliPath}". Install it, or set vaultAutofill.cliPath.`
            : message,
          kind,
        ),
      )
    })

    // If bw exits before reading its input, writing fails with EPIPE; the exit code reports the real problem.
    child.stdin.on('error', () => undefined)
    child.stdin.end(request.input ?? '')
  })
}

/** Maps the CLI's error text to a kind. The texts are the CLI's own messages, matched loosely. */
export function classifyBwError(message: string): BwErrorKind {
  const text = message.toLowerCase()
  // On Windows the CLI runs through cmd.exe, which reports a missing program in its own words.
  if (
    text.includes('is not recognized as an internal or external command') ||
    text.includes('the system cannot find the path specified')
  ) {
    return 'notFound'
  }
  if (text.includes('not logged in')) {
    return 'unauthenticated'
  }
  if (
    text.includes('invalid master password') ||
    text.includes('username or password is incorrect')
  ) {
    return 'invalidPassword'
  }
  // Bitwarden says "client_id or client_secret is incorrect"; Vaultwarden says "Invalid client_id" or "Incorrect client_secret".
  if (
    text.includes('client_id or client_secret') ||
    text.includes('invalid client_id') ||
    text.includes('incorrect client_secret') ||
    text.includes('invalid client_secret')
  ) {
    return 'invalidApiKey'
  }
  // Two-step login without a code: one method ("Code is required.") or several ("No provider selected").
  if (
    text.includes('code is required') ||
    text.includes('no provider selected')
  ) {
    return 'twoFactorRequired'
  }
  if (
    text.includes('vault is locked') ||
    text.includes('session key is invalid')
  ) {
    return 'locked'
  }
  if (text.includes('out of date')) {
    return 'outOfDate'
  }
  return 'failed'
}
