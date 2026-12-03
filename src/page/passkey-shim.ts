import type {
  AssertedCredentialMessage,
  CreatedCredentialMessage,
  CredentialDescriptorMessage,
  HostToPagePasskeyMessage,
  PageToHostPasskeyMessage,
} from '../passkeys/ceremony-messages'
import { PASSKEY_BINDING, PASSKEY_RESOLVER } from './page-protocol'

/**
 * The passkey script, injected into each page's main world before the page's own scripts run.
 *
 * VS Code's integrated browser has no WebAuthn support of its own, so this replaces
 * `navigator.credentials.create` and `get` for public-key requests and forwards them to the
 * extension. It decides nothing: the extension takes the origin from the browser, asks the user
 * in VS Code, does the cryptography and sends back a finished credential, which this script
 * dresses as a real `PublicKeyCredential`.
 */
;(() => {
  const scope = window as unknown as Record<string | symbol, unknown>
  const binding = scope[PASSKEY_BINDING]
  if (
    typeof binding !== 'function' ||
    !navigator.credentials ||
    typeof PublicKeyCredential === 'undefined'
  ) {
    return
  }
  // Removing the global keeps casual page scripts from calling the binding directly. It is not a
  // security boundary (the page can still reach it), and the extension treats every request as
  // untrusted: it checks the origin from the browser and asks the user in VS Code.
  try {
    delete scope[PASSKEY_BINDING]
  } catch {
    // Some pages freeze globals; the binding still works.
  }

  // When the extension reconnects to a page that is already open, the script runs again with a
  // new binding. Wrapping a second time would hand fallbacks to the dead first wrapper, so the
  // first install is kept and only its channel is replaced.
  const STATE = Symbol.for('vault-autofill.passkeys')
  const existing = scope[STATE] as
    { send: (payload: string) => void } | undefined
  if (existing) {
    existing.send = binding as (payload: string) => void
    return
  }
  const channel = { send: binding as (payload: string) => void }
  Object.defineProperty(scope, STATE, { value: channel })
  const send = (payload: string) => channel.send(payload)

  const credentials = navigator.credentials
  const nativeCreate = credentials.create.bind(credentials)
  const nativeGet = credentials.get.bind(credentials)
  // Pending requests, in an object with no prototype: page scripts can replace Map or Object
  // methods, but cannot intercept lookups on a null-prototype object.
  const waiting: Record<
    string,
    { resolve: (message: HostToPagePasskeyMessage) => void } | undefined
  > = Object.create(null)

  Object.defineProperty(scope, PASSKEY_RESOLVER, {
    value: (requestId: string, message: HostToPagePasskeyMessage) => {
      waiting[requestId]?.resolve(message)
      delete waiting[requestId]
    },
  })

  function toBase64Url(source: BufferSource): string {
    const bytes =
      source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    let binary = ''
    for (const byte of bytes) {
      binary += String.fromCharCode(byte)
    }
    return btoa(binary)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  }

  function fromBase64Url(text: string): ArrayBuffer {
    const binary = atob(
      text.replace(/-/g, '+').replace(/_/g, '/') +
        '='.repeat((4 - (text.length % 4)) % 4),
    )
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes.buffer
  }

  function descriptors(
    list: readonly PublicKeyCredentialDescriptor[] | undefined,
  ): CredentialDescriptorMessage[] | undefined {
    return list?.map((entry) => ({
      id: toBase64Url(entry.id),
      type: entry.type,
      transports: entry.transports ? [...entry.transports] : undefined,
    }))
  }

  /** Sends one request and waits for the answer, rejecting early if the page aborts. */
  function ask(
    message: PageToHostPasskeyMessage,
    signal: AbortSignal | undefined,
  ): Promise<HostToPagePasskeyMessage> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(
          signal.reason ??
            new DOMException('The operation was aborted.', 'AbortError'),
        )
        return
      }
      const onAbort = () => {
        delete waiting[message.requestId]
        send(JSON.stringify({ kind: 'abort', requestId: message.requestId }))
        reject(
          signal?.reason ??
            new DOMException('The operation was aborted.', 'AbortError'),
        )
      }
      // Once answered, a later abort has nothing to cancel and must not send a stray message.
      waiting[message.requestId] = {
        resolve: (answer) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      send(JSON.stringify(message))
    })
  }

  function failWith(
    message: HostToPagePasskeyMessage & { outcome: 'error' },
  ): never {
    throw new DOMException(message.message, message.name)
  }

  function asCreatedCredential(
    message: CreatedCredentialMessage,
  ): PublicKeyCredential {
    const response = {
      clientDataJSON: fromBase64Url(message.clientDataJSON),
      attestationObject: fromBase64Url(message.attestationObject),
      getAuthenticatorData: () => fromBase64Url(message.authenticatorData),
      getPublicKey: () => fromBase64Url(message.publicKey),
      getPublicKeyAlgorithm: () => message.publicKeyAlgorithm,
      getTransports: () => [...message.transports],
    }
    const credential = {
      id: message.id,
      rawId: fromBase64Url(message.id),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response,
      getClientExtensionResults: () =>
        message.credProps ? { credProps: message.credProps } : {},
      toJSON: () => ({
        id: message.id,
        rawId: message.id,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: message.credProps
          ? { credProps: message.credProps }
          : {},
        response: {
          clientDataJSON: message.clientDataJSON,
          attestationObject: message.attestationObject,
          authenticatorData: message.authenticatorData,
          publicKey: message.publicKey,
          publicKeyAlgorithm: message.publicKeyAlgorithm,
          transports: message.transports,
        },
      }),
    }
    // Make `instanceof` checks in site code pass, as they would for a native credential.
    Object.setPrototypeOf(response, AuthenticatorAttestationResponse.prototype)
    Object.setPrototypeOf(credential, PublicKeyCredential.prototype)
    return credential as unknown as PublicKeyCredential
  }

  function asAssertedCredential(
    message: AssertedCredentialMessage,
  ): PublicKeyCredential {
    const response = {
      clientDataJSON: fromBase64Url(message.clientDataJSON),
      authenticatorData: fromBase64Url(message.authenticatorData),
      signature: fromBase64Url(message.signature),
      userHandle: message.userHandle ? fromBase64Url(message.userHandle) : null,
    }
    const credential = {
      id: message.id,
      rawId: fromBase64Url(message.id),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response,
      getClientExtensionResults: () => ({}),
      toJSON: () => ({
        id: message.id,
        rawId: message.id,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: message.clientDataJSON,
          authenticatorData: message.authenticatorData,
          signature: message.signature,
          userHandle: message.userHandle ?? undefined,
        },
      }),
    }
    Object.setPrototypeOf(response, AuthenticatorAssertionResponse.prototype)
    Object.setPrototypeOf(credential, PublicKeyCredential.prototype)
    return credential as unknown as PublicKeyCredential
  }

  function newRequestId(): string {
    return crypto.randomUUID()
  }

  async function create(
    options?: CredentialCreationOptions,
  ): Promise<Credential | null> {
    const publicKey = options?.publicKey
    if (!publicKey) {
      return nativeCreate(options)
    }
    // Conditional creation ("upgrade to a passkey" after a password sign-in) must never prompt.
    // Declining quietly is what the specification expects when it cannot be done silently.
    if ((options as { mediation?: string }).mediation === 'conditional') {
      throw new DOMException(
        'Conditional passkey creation is not supported.',
        'NotAllowedError',
      )
    }

    const answer = await ask(
      {
        kind: 'create',
        requestId: newRequestId(),
        options: {
          rp: { id: publicKey.rp.id, name: publicKey.rp.name },
          user: {
            id: toBase64Url(publicKey.user.id),
            name: publicKey.user.name,
            displayName: publicKey.user.displayName,
          },
          challenge: toBase64Url(publicKey.challenge),
          // Some sites (Keycloak) send the algorithm as a string; drop anything that is not a number.
          pubKeyCredParams: publicKey.pubKeyCredParams
            .map((param) => ({ type: param.type, alg: Number(param.alg) }))
            .filter((param) => Number.isSafeInteger(param.alg)),
          excludeCredentials: descriptors(publicKey.excludeCredentials),
          authenticatorSelection: publicKey.authenticatorSelection
            ? {
                residentKey: publicKey.authenticatorSelection.residentKey,
                requireResidentKey:
                  publicKey.authenticatorSelection.requireResidentKey,
                userVerification:
                  publicKey.authenticatorSelection.userVerification,
              }
            : undefined,
          credProps: publicKey.extensions?.credProps === true,
        },
      },
      options.signal,
    )

    if (answer.outcome === 'fallback') {
      return nativeCreate(options)
    }
    if (answer.outcome === 'error') {
      failWith(answer)
    }
    if (answer.credential.type !== 'create') {
      throw new DOMException('Unexpected passkey response.', 'UnknownError')
    }
    return asCreatedCredential(answer.credential)
  }

  async function get(
    options?: CredentialRequestOptions,
  ): Promise<Credential | null> {
    const publicKey = options?.publicKey
    if (!publicKey) {
      return nativeGet(options)
    }
    // Conditional requests (passkeys offered in a username box's suggestions) are sent by many
    // sites on page load. Answering them would open a prompt the user did not ask for, and handing
    // them to the browser makes VS Code on Windows open the system passkey dialog. So they wait,
    // as they would in a browser with nothing to suggest, until the site cancels them.
    if (options.mediation === 'conditional') {
      return waitUntilAborted(options.signal)
    }

    const answer = await ask(
      {
        kind: 'get',
        requestId: newRequestId(),
        options: {
          rpId: publicKey.rpId,
          challenge: toBase64Url(publicKey.challenge),
          allowCredentials: descriptors(publicKey.allowCredentials),
          userVerification: publicKey.userVerification,
        },
      },
      options.signal,
    )

    if (answer.outcome === 'fallback') {
      return nativeGet(options)
    }
    if (answer.outcome === 'error') {
      failWith(answer)
    }
    if (answer.credential.type !== 'get') {
      throw new DOMException('Unexpected passkey response.', 'UnknownError')
    }
    return asAssertedCredential(answer.credential)
  }

  /** A request that stays pending until the page aborts it. */
  function waitUntilAborted(signal: AbortSignal | undefined): Promise<never> {
    return new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        reject(
          signal.reason ??
            new DOMException('The operation was aborted.', 'AbortError'),
        )
        return
      }
      signal?.addEventListener(
        'abort',
        () =>
          reject(
            signal.reason ??
              new DOMException('The operation was aborted.', 'AbortError'),
          ),
        { once: true },
      )
    })
  }

  Object.defineProperty(credentials, 'create', {
    value: create,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(credentials, 'get', {
    value: get,
    configurable: true,
    writable: true,
  })
  // Sites check this before offering to create a passkey; requests are now answered from the vault.
  Object.defineProperty(
    PublicKeyCredential,
    'isUserVerifyingPlatformAuthenticatorAvailable',
    {
      value: () => Promise.resolve(true),
      configurable: true,
      writable: true,
    },
  )
  // Tell sites passkey suggestions in username boxes are not available, so most never ask.
  Object.defineProperty(
    PublicKeyCredential,
    'isConditionalMediationAvailable',
    {
      value: () => Promise.resolve(false),
      configurable: true,
      writable: true,
    },
  )
  const nativeCapabilities = (
    PublicKeyCredential as unknown as {
      getClientCapabilities?: () => Promise<Record<string, boolean>>
    }
  ).getClientCapabilities
  if (typeof nativeCapabilities === 'function') {
    Object.defineProperty(PublicKeyCredential, 'getClientCapabilities', {
      value: async () => ({
        ...(await nativeCapabilities.call(PublicKeyCredential)),
        conditionalGet: false,
        conditionalCreate: false,
        passkeyPlatformAuthenticator: true,
        userVerifyingPlatformAuthenticator: true,
      }),
      configurable: true,
      writable: true,
    })
  }
})()
