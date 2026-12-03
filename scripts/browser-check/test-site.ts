import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'

import {
  type WebAuthnCredential,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'

/**
 * A small relying party for the browser check: a login form, a one-time-code field and passkey
 * buttons, with the server side verified by @simplewebauthn/server, independent of this extension.
 *
 * @param port Port on localhost; WebAuthn allows plain HTTP only there.
 * @returns The server, its origin and the passkeys it has registered.
 */
export function startTestSite(port: number) {
  const origin = `http://localhost:${port}`
  const rpID = 'localhost'
  const state: {
    challenge: string | undefined
    credentials: WebAuthnCredential[]
  } = { challenge: undefined, credentials: [] }

  const page = `<!doctype html>
<html><head><meta charset="utf-8"><title>Browser check</title></head>
<body>
  <form id="login">
    <input id="username" name="username" autocomplete="username" placeholder="Email">
    <input id="password" name="password" type="password" autocomplete="current-password">
    <button type="submit">Sign in</button>
  </form>
  <input id="otp" name="otp" autocomplete="one-time-code" inputmode="numeric" maxlength="6" style="margin-top:40px">
  <p id="status">ready</p>
  <iframe id="framed" style="width:300px;height:80px"></iframe>
  <script>
    const status = (text) => (document.getElementById('status').textContent = text)
    async function post(path, body) {
      const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
      return response.json()
    }
    window.registerPasskey = async () => {
      try {
        const options = await post('/register/options')
        const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })
        const checks = { isCredential: credential instanceof PublicKeyCredential, isAttestation: credential.response instanceof AuthenticatorAttestationResponse }
        const result = await post('/register/verify', credential.toJSON())
        status('register:' + JSON.stringify({ ...result, ...checks }))
      } catch (error) {
        status('register-error:' + error.name + ':' + error.message)
      }
    }
    window.signIn = async () => {
      try {
        const options = await post('/login/options')
        const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) })
        const result = await post('/login/verify', credential.toJSON())
        status('login:' + JSON.stringify(result))
      } catch (error) {
        status('login-error:' + error.name + ':' + error.message)
      }
    }
  </script>
</body></html>`

  const framedPage = `<!doctype html><html><body><script>
    window.tryPasskey = async () => {
      try {
        await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), rpId: 'localhost' } })
        return 'resolved'
      } catch (error) {
        return error.name
      }
    }
  </script></body></html>`

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = []
    for await (const chunk of request) {
      chunks.push(chunk)
    }
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString('utf8'))
      : {}
    const json = (value: unknown) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }

    switch (new URL(request.url ?? '/', origin).pathname) {
      case '/':
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end(page)
        return
      case '/framed':
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end(framedPage)
        return
      case '/register/options': {
        const options = await generateRegistrationOptions({
          rpName: 'Browser Check',
          rpID,
          userName: 'ada@example.test',
          userDisplayName: 'Ada',
          authenticatorSelection: {
            residentKey: 'required',
            userVerification: 'preferred',
          },
        })
        state.challenge = options.challenge
        json(options)
        return
      }
      case '/register/verify': {
        try {
          const result = await verifyRegistrationResponse({
            response: body,
            expectedChallenge: state.challenge!,
            expectedOrigin: origin,
            expectedRPID: rpID,
            requireUserVerification: false,
          })
          if (result.verified) {
            state.credentials.push(result.registrationInfo!.credential)
          }
          json({ verified: result.verified })
        } catch (error) {
          json({ verified: false, error: (error as Error).message })
        }
        return
      }
      case '/login/options': {
        const options = await generateAuthenticationOptions({
          rpID,
          userVerification: 'required',
        })
        state.challenge = options.challenge
        json(options)
        return
      }
      case '/login/verify': {
        const credential = state.credentials.find(
          (entry) => entry.id === body.id,
        )
        if (!credential) {
          json({ verified: false, error: 'unknown credential' })
          return
        }
        try {
          const result = await verifyAuthenticationResponse({
            response: body,
            expectedChallenge: state.challenge!,
            expectedOrigin: origin,
            expectedRPID: rpID,
            credential,
            requireUserVerification: true,
          })
          json({
            verified: result.verified,
            userVerified: result.authenticationInfo.userVerified,
          })
        } catch (error) {
          json({ verified: false, error: (error as Error).message })
        }
        return
      }
      default:
        response.writeHead(404)
        response.end()
    }
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      response.writeHead(500)
      response.end(String(error))
    })
  })
  return new Promise<{
    server: ReturnType<typeof createServer>
    state: typeof state
    origin: string
  }>((resolve) =>
    server.listen(port, '127.0.0.1', () => resolve({ server, state, origin })),
  )
}
