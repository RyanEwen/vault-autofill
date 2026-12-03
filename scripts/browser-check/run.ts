import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { AutofillController } from '../../src/autofill/autofill-controller'
import { CdpClient, type CdpTransport } from '../../src/browser/cdp-client'
import {
  PageAgent,
  type PageMessageHandlers,
} from '../../src/browser/page-agent'
import { PasskeyController } from '../../src/passkeys/passkey-controller'
import { BwCli } from '../../src/vault/bw-cli'
import { UnlockMemory } from '../../src/vault/unlock-memory'
import { Vault } from '../../src/vault/vault'
import { VaultController } from '../../src/vault/vault-controller'
import { passkeyOf } from '../../src/vault/vault-item'
import { startTestSite } from './test-site'

/**
 * End-to-end check of the extension's browser side, outside VS Code.
 *
 * Drives a real headless Chromium in Docker over CDP, the same protocol VS Code's browser API
 * carries, with the real controllers, page scripts and Bitwarden CLI against a throwaway server.
 * VS Code's pickers and prompts are replaced by a stand-in that answers automatically.
 *
 * What it does not prove: VS Code's own CDP proxy, its editor UI, and Bitwarden's apps reading
 * the passkeys back. Those need a real VS Code session and a real vault.
 *
 * Environment:
 *   BROWSER_CHECK_BW       path to a `bw` launcher signed in to a throwaway account (locked)
 *   BROWSER_CHECK_PASSWORD that account's master password
 *   BROWSER_CHECK_FRESH_BW optional second launcher with its own data folder, to read back from the server
 */

const CHROME_IMAGE = 'chromedp/headless-shell:159.0.8154.34'
const CHROME_CONTAINER = 'vault-autofill-browser-check'
const CHROME_PORT = 9333
const SITE_PORT = 47321

const bwPath = requireEnv('BROWSER_CHECK_BW')
const masterPassword = requireEnv('BROWSER_CHECK_PASSWORD')

type Answers = {
  password?: string
  pick?: (
    items: { label: string; value?: unknown }[],
    title: string,
  ) => { label: string; value?: unknown } | undefined
  message?: (text: string, options: string[]) => string | undefined
  settings?: Record<string, unknown>
}
const answers = globalThis as unknown as { browserCheck: Answers }

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Set ${name}; see the comment at the top of this file.`)
  }
  return value
}

/** Starts headless Chromium in Docker on the host network, so it can reach the test site on localhost. */
function startChrome(): void {
  execFileSync('docker', ['rm', '-f', CHROME_CONTAINER], { stdio: 'ignore' })
  execFileSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      CHROME_CONTAINER,
      '--network',
      'host',
      '--memory',
      '1500m',
      '--memory-swap',
      '1500m',
      '--shm-size',
      '512m',
      CHROME_IMAGE,
      `--remote-debugging-port=${CHROME_PORT}`,
      '--remote-debugging-address=127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
}

async function connectToChrome(): Promise<CdpTransport> {
  let endpoint: string | undefined
  for (let attempt = 0; attempt < 50 && !endpoint; attempt++) {
    try {
      const version = (await (
        await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`)
      ).json()) as { webSocketDebuggerUrl: string }
      endpoint = version.webSocketDebuggerUrl
    } catch {
      await sleep(200)
    }
  }
  assert.ok(endpoint, 'Chromium did not start')

  const socket = new WebSocket(endpoint)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })

  // Adapts the socket to the shape of VS Code's BrowserCDPSession.
  return {
    sendMessage: async (message) => socket.send(JSON.stringify(message)),
    onDidReceiveMessage: (listener) => {
      const handler = (event: MessageEvent) =>
        listener(JSON.parse(String(event.data)))
      socket.addEventListener('message', handler)
      return { dispose: () => socket.removeEventListener('message', handler) }
    },
    onDidClose: (listener) => {
      const handler = () => listener()
      socket.addEventListener('close', handler)
      return { dispose: () => socket.removeEventListener('close', handler) }
    },
    close: async () => socket.close(),
  }
}

async function waitFor<T>(
  what: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 30_000,
): Promise<T> {
  const started = Date.now()
  let value = await read()
  while (!done(value)) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `Timed out waiting for ${what}; last value: ${JSON.stringify(value)}`,
      )
    }
    await sleep(150)
    value = await read()
  }
  return value
}

async function main(): Promise<void> {
  const shownLog = ((
    globalThis as unknown as { browserCheckShown?: unknown[] }
  ).browserCheckShown ??= []) as {
    type: string
    text?: string
    title?: string
  }[]
  const { server, origin } = await startTestSite(SITE_PORT)
  startChrome()
  const client = new CdpClient(await connectToChrome())

  const log = {
    info: console.log,
    warn: console.warn,
    error: console.error,
  } as never
  const vault = new Vault(new BwCli(() => bwPath))
  const secrets = new Map<string, string>()
  const vaultController = new VaultController(
    vault,
    log,
    new UnlockMemory({
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
    } as never),
  )
  const passkeys = new PasskeyController(vault, vaultController, log)
  const autofill = new AutofillController(
    vault,
    vaultController,
    () => undefined,
    log,
  )
  const handlers: PageMessageHandlers = {
    onAutofillMessage: (payload, source) =>
      autofill.onAutofillMessage(payload, source),
    onPasskeyMessage: (payload, source) =>
      passkeys.onPasskeyMessage(payload, source),
  }
  const scripts = {
    autofill: readFileSync('dist/page/autofill-world.js', 'utf8'),
    passkey: readFileSync('dist/page/passkey-shim.js', 'utf8'),
  }

  let agent: PageAgent | undefined
  // Stands in for "is this the active browser tab", so the check can play a background tab.
  let tabIsActive = true
  // Stands in for the fill button setting and excluded sites.
  let fillButtonOn = true
  client.onEvent((event) => {
    if (event.method === 'Target.attachedToTarget') {
      const info = event.params as {
        sessionId: string
        targetInfo: { type: string }
      }
      if (info.targetInfo.type === 'page' && !agent) {
        agent = new PageAgent(client, info.sessionId, scripts, handlers, {
          isActiveTab: () => tabIsActive,
          fillButtonFor: () => fillButtonOn,
        })
        void agent.start()
      }
    }
  })

  const evaluate = async <T>(expression: string): Promise<T> => {
    const response = await client.send<{
      result: { value: T }
      exceptionDetails?: { exception?: { description?: string }; text?: string }
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      agent!.sessionId,
    )
    if (response.exceptionDetails) {
      const details = response.exceptionDetails
      throw new Error(
        `Page script failed: ${details.exception?.description ?? details.text}`,
      )
    }
    return response.result.value
  }
  /** A real mouse click, which the page sees as trusted. */
  const click = async (x: number, y: number) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await client.send(
        'Input.dispatchMouseEvent',
        { type, x, y, button: 'left', clickCount: 1 },
        agent!.sessionId,
      )
    }
  }
  /** Clicks inside a field, which focuses it and shows the fill button when allowed. */
  const clickFieldOnly = async (selector: string) => {
    const rect = await evaluate<{ left: number; top: number; height: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { left: r.left, top: r.top, height: r.height } })()`,
    )
    await click(rect.left + 10, rect.top + rect.height / 2)
    await sleep(150)
  }
  /** Clicks a field, then the fill button the fill script places inside its right edge. */
  const clickFillButton = async (selector: string) => {
    const rect = await evaluate<{
      left: number
      right: number
      top: number
      height: number
    }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, height: r.height } })()`,
    )
    await click(rect.left + 10, rect.top + rect.height / 2)
    await sleep(100)
    const size = Math.min(22, Math.max(14, rect.height - 6))
    await click(rect.right - 6 - size / 2, rect.top + rect.height / 2)
  }
  const status = () =>
    evaluate<string>(`document.getElementById('status').textContent`)
  const pickByLabel =
    (label: string) => (items: { label: string; value?: unknown }[]) =>
      items.find(
        (item) => item.label.includes(label) && item.value !== undefined,
      )

  // Unique per run, so items left in the throwaway vault by earlier runs are never picked.
  const loginName = `Check login ${Date.now()}`
  const results: string[] = []
  const pass = (name: string) => {
    results.push(name)
    console.log(`  ok  ${name}`)
  }

  try {
    await client.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    await client.send('Target.createTarget', { url: 'about:blank' })
    await waitFor('the page agent', async () => agent, Boolean)
    await sleep(300)
    await client.send('Page.navigate', { url: `${origin}/` }, agent!.sessionId)
    await waitFor(
      'the page to load',
      () => evaluate<string>('document.readyState'),
      (state) => state === 'complete',
    )

    answers.browserCheck = {
      password: masterPassword,
      message: (_text, options) =>
        options.find((option) => option === 'Fill' || option === 'Replace'),
    }

    // 1. Unlock through the prompt, with the real CLI.
    assert.equal(await vaultController.ensureUnlocked(), true)
    assert.equal(vault.state, 'unlocked')
    pass('unlocks the vault through the Bitwarden CLI')

    // 2. Nothing the extension adds is reachable from the page's own scripts.
    const leaked = await evaluate<string>(
      `[typeof window.__vaultAutofillRequest, typeof window.__vaultAutofillApi, typeof window.__vaultAutofillPasskey].join(',')`,
    )
    assert.equal(leaked, 'undefined,undefined,undefined')
    pass('keeps its bindings and fill API out of the page')

    // 2b. Conditional requests (sent by many sites on load) open nothing and wait until the site cancels them.
    const promptsBefore = shownLog.length
    const conditional = await evaluate<string>(`(async () => {
      const available = await PublicKeyCredential.isConditionalMediationAvailable()
      const controller = new AbortController()
      const request = navigator.credentials.get({ mediation: 'conditional', signal: controller.signal, publicKey: { challenge: new Uint8Array(32) } })
      await new Promise((resolve) => setTimeout(resolve, 500))
      controller.abort()
      try { await request; return 'resolved' } catch (error) { return available + ':' + error.name }
    })()`)
    assert.equal(conditional, 'false:AbortError')
    assert.equal(
      shownLog.length,
      promptsBefore,
      'a conditional request must not prompt',
    )
    pass(
      'leaves conditional passkey requests silent until the site cancels them',
    )

    // 2c. The fill button honours its setting (and excluded sites), on pages already open.
    const buttonShown = () =>
      evaluate<boolean>(
        `[...document.documentElement.children].some((element) => element.tagName === 'DIV' && element.style.zIndex === '2147483647' && element.style.display === 'block')`,
      )
    fillButtonOn = false
    await agent!.applyFillOptions()
    await evaluate('document.activeElement?.blur()')
    await sleep(200)
    await clickFieldOnly('#username')
    assert.equal(await buttonShown(), false, 'button shown while turned off')
    fillButtonOn = true
    await agent!.applyFillOptions()
    await evaluate('document.activeElement?.blur()')
    await sleep(200)
    await clickFieldOnly('#username')
    assert.equal(await buttonShown(), true, 'button missing while turned on')
    pass('shows the fill button only when the setting allows it')

    // 3. Fill a login from the button in the username field.
    const login = await vault.createLogin((item) => {
      item.name = loginName
      item.login = {
        ...item.login,
        uris: [{ match: null, uri: origin }],
        username: 'ada@example.test',
        password: 'correct horse',
        totp: 'JBSWY3DPEHPK3PXP',
      }
    })
    answers.browserCheck.pick = pickByLabel(loginName)
    await clickFillButton('#username')
    const filled = await waitFor(
      'the login fill',
      () =>
        evaluate<string[]>(
          `[document.getElementById('username').value, document.getElementById('password').value]`,
        ),
      (values) => values[1] !== '',
    )
    assert.deepEqual(filled, ['ada@example.test', 'correct horse'])
    pass('fills username and password after a trusted click on the fill button')

    // 4. The one-time-code field gets the item's current code.
    await clickFillButton('#otp')
    const code = await waitFor(
      'the code fill',
      () => evaluate<string>(`document.getElementById('otp').value`),
      (value) => value !== '',
    )
    const expected = await vault.getTotp(login.id)
    assert.match(code, /^\d{6}$/)
    assert.ok(
      code === expected || Date.now() % 30_000 < 3_000,
      `code ${code} is not the current code ${expected}`,
    )
    pass('fills the current one-time code into the code field')

    // 5. A scripted (untrusted) click from the page does nothing.
    const before = shownLog.length
    await evaluate(
      `(() => { const e = new MouseEvent('click', { bubbles: true }); document.elementFromPoint(document.getElementById('username').getBoundingClientRect().right - 17, document.getElementById('username').getBoundingClientRect().top + 10)?.dispatchEvent(e) })()`,
    )
    await sleep(500)
    assert.equal(
      shownLog.slice(before).filter((entry) => entry.type === 'pick').length,
      0,
    )
    pass('ignores scripted clicks on the fill button')

    // 6. Register a passkey, saved onto the existing login; the site verifies it independently.
    answers.browserCheck.pick = pickByLabel(loginName)
    await evaluate('registerPasskey()')
    const registered = await waitFor('registration', status, (text) =>
      text.startsWith('register'),
    )
    assert.equal(
      registered,
      'register:{"verified":true,"isCredential":true,"isAttestation":true}',
    )
    const saved = await vault.getItem(login.id)
    assert.equal(
      saved.login?.password,
      'correct horse',
      'saving the passkey must keep the password',
    )
    assert.equal(
      saved.login?.totp,
      'JBSWY3DPEHPK3PXP',
      'saving the passkey must keep the code secret',
    )
    assert.equal(passkeyOf(saved)?.rpId, 'localhost')
    pass(
      'creates a passkey the site verifies, saved to the chosen login with its other fields kept',
    )

    // 7. Sign in with it; the site requires user verification, met by the recent unlock.
    answers.browserCheck.pick = pickByLabel(loginName)
    await evaluate('signIn()')
    const signedIn = await waitFor('sign-in', status, (text) =>
      text.startsWith('login'),
    )
    assert.equal(signedIn, 'login:{"verified":true,"userVerified":true}')
    pass('signs in with the passkey, verified by the site')

    // 8. Declining in the picker gives the site NotAllowedError.
    answers.browserCheck.pick = () => undefined
    await evaluate('signIn()')
    assert.match(
      await waitFor('declined sign-in', status, (text) =>
        text.startsWith('login-error'),
      ),
      /^login-error:NotAllowedError/,
    )
    pass('answers NotAllowedError when the user declines')

    // 9. A frame inside the page cannot use passkeys.
    await evaluate(
      `new Promise((resolve) => { framed.onload = resolve; framed.src = '/framed' })`,
    )
    answers.browserCheck.pick = pickByLabel(loginName)
    assert.equal(
      await evaluate<string>(`framed.contentWindow.tryPasskey()`),
      'NotAllowedError',
    )
    pass('refuses passkey requests from frames')

    // 11. A page that navigates while the user is choosing gets nothing filled.
    await evaluate(
      `document.getElementById('username').value = ''; document.getElementById('password').value = ''`,
    )
    answers.browserCheck.pick = (items) => {
      // Navigate the page (same site, new document) at the moment the user picks.
      void client.send(
        'Page.navigate',
        { url: `${origin}/?moved` },
        agent!.sessionId,
      )
      return pickByLabel(loginName)(items)
    }
    const warningsBefore = shownLog.filter(
      (entry) => entry.type === 'warning',
    ).length
    await clickFillButton('#username')
    await waitFor(
      'the refusal',
      async () => shownLog.filter((entry) => entry.type === 'warning').length,
      (count) => count > warningsBefore,
    )
    await waitFor(
      'the new page',
      () => evaluate<string>('location.search'),
      (search) => search === '?moved',
    )
    await waitFor(
      'the new page to load',
      () => evaluate<string>('document.readyState'),
      (state) => state === 'complete',
    )
    assert.deepEqual(
      await evaluate<string[]>(
        `[document.getElementById('username').value, document.getElementById('password').value]`,
      ),
      ['', ''],
    )

    assert.match(
      shownLog.filter((entry) => entry.type === 'warning').at(-1)?.text ?? '',
      /page changed/,
    )
    pass('fills nothing when the page navigates while the user is choosing')

    // 12. A passkey ceremony ends when its page navigates, and nothing is signed.
    answers.browserCheck.pick = (items) => {
      void client.send(
        'Page.navigate',
        { url: `${origin}/?moved-again` },
        agent!.sessionId,
      )
      return pickByLabel(loginName)(items)
    }
    const counterBefore = passkeyOf(await vault.getItem(login.id))?.counter
    // The page's own call is cut short by the navigation, so it is not awaited.
    void evaluate('signIn()').catch(() => undefined)
    await waitFor(
      'the new page',
      () => evaluate<string>('location.search'),
      (search) => search === '?moved-again',
    )
    await sleep(1500)
    assert.equal(
      await status(),
      'ready',
      'the new page must not receive a sign-in',
    )
    assert.equal(
      passkeyOf(await vault.getItem(login.id))?.counter,
      counterBefore,
    )
    pass('abandons a passkey sign-in when its page navigates')

    // 13. A background tab cannot open a passkey picker.
    tabIsActive = false
    answers.browserCheck.pick = pickByLabel(loginName)
    const picksBefore = shownLog.filter((entry) => entry.type === 'pick').length
    await evaluate('signIn()')
    assert.match(
      await waitFor('background refusal', status, (text) =>
        text.startsWith('login'),
      ),
      /^login-error:NotAllowedError/,
    )
    assert.equal(
      shownLog.filter((entry) => entry.type === 'pick').length,
      picksBefore,
    )
    tabIsActive = true
    pass('refuses passkey requests from a background tab without prompting')

    // 10. The passkey is on the server: a separate CLI with its own data folder reads it back.
    const freshBw = process.env.BROWSER_CHECK_FRESH_BW
    if (freshBw) {
      const env = { ...process.env, BW_PASSWORD: masterPassword }
      const session = execFileSync(
        freshBw,
        ['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'],
        { env },
      )
        .toString()
        .trim()
      execFileSync(freshBw, ['sync'], { env: { ...env, BW_SESSION: session } })
      const fromServer = JSON.parse(
        execFileSync(freshBw, ['get', 'item', login.id], {
          env: { ...env, BW_SESSION: session },
        }).toString(),
      )
      assert.equal(
        fromServer.login.fido2Credentials[0].credentialId,
        passkeyOf(saved)?.credentialId,
      )
      pass('the saved passkey reads back from the server in a separate CLI')
    }

    console.log(`\nBrowser check passed (${results.length} checks).`)
  } finally {
    await vaultController.lock().catch(() => undefined)
    client.dispose()
    server.close()
    execFileSync('docker', ['rm', '-f', CHROME_CONTAINER], { stdio: 'ignore' })
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error)
    process.exit(1)
  },
)
