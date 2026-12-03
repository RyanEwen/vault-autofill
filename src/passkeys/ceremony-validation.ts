import type {
  CreateOptionsMessage,
  CredentialDescriptorMessage,
  GetOptionsMessage,
  PageToHostPasskeyMessage,
} from './ceremony-messages'

/**
 * Checks a passkey message from a page before anything trusts it. Pages are untrusted, so every
 * field is checked for type and size; a message that does not fit is rejected whole.
 *
 * Limits follow WebAuthn where it sets them (a user handle is at most 64 bytes) and are generous
 * elsewhere, only to keep a hostile page from sending huge values.
 */

const BASE64URL = /^[A-Za-z0-9_-]*$/
const REQUEST_ID = /^[\w-]{1,64}$/
const MAX_TEXT = 256
const MAX_LIST = 256
/**
 * WebAuthn sets no upper limit on a challenge, and some sites send long ones (Google's are well over
 * a kilobyte). This only stops absurd sizes.
 */
const MAX_CHALLENGE = 16_384

/** Raised for a message that does not have the expected shape. */
export class InvalidPasskeyMessage extends Error {}

/**
 * The request id of a message that failed `parsePasskeyMessage`, when it has a usable one, so the
 * page can still be answered with an error instead of waiting forever.
 */
export function readRequestId(payload: string): string | undefined {
  try {
    const raw = JSON.parse(payload) as { requestId?: unknown }
    return typeof raw.requestId === 'string' && REQUEST_ID.test(raw.requestId)
      ? raw.requestId
      : undefined
  } catch {
    return undefined
  }
}

/** Parses and checks a message; throws `InvalidPasskeyMessage` when it does not fit. */
export function parsePasskeyMessage(payload: string): PageToHostPasskeyMessage {
  let raw: unknown
  try {
    raw = JSON.parse(payload)
  } catch {
    throw new InvalidPasskeyMessage('Not JSON')
  }
  const message = record(raw, 'message')
  const requestId = text(message.requestId, 'requestId', 64)
  if (!REQUEST_ID.test(requestId)) {
    throw new InvalidPasskeyMessage('Bad requestId')
  }

  switch (message.kind) {
    case 'abort':
      return { kind: 'abort', requestId }
    case 'create':
      return {
        kind: 'create',
        requestId,
        options: createOptions(message.options),
      }
    case 'get':
      return { kind: 'get', requestId, options: getOptions(message.options) }
    default:
      throw new InvalidPasskeyMessage('Unknown kind')
  }
}

function createOptions(value: unknown): CreateOptionsMessage {
  const options = record(value, 'options')
  const rp = record(options.rp, 'rp')
  const user = record(options.user, 'user')
  const selection =
    options.authenticatorSelection === undefined
      ? undefined
      : record(options.authenticatorSelection, 'authenticatorSelection')

  return {
    rp: {
      id: optionalText(rp.id, 'rp.id', 253),
      name: text(rp.name, 'rp.name', MAX_TEXT),
    },
    user: {
      // A user handle is at most 64 bytes: 86 base64url characters.
      id: base64url(user.id, 'user.id', 1, 86),
      name: text(user.name, 'user.name', MAX_TEXT),
      displayName:
        optionalText(user.displayName, 'user.displayName', MAX_TEXT) ?? '',
    },
    challenge: base64url(options.challenge, 'challenge', 1, MAX_CHALLENGE),
    pubKeyCredParams: list(
      options.pubKeyCredParams,
      'pubKeyCredParams',
      32,
    ).map((entry) => {
      const param = record(entry, 'pubKeyCredParams[]')
      if (!Number.isSafeInteger(param.alg)) {
        throw new InvalidPasskeyMessage('Bad alg')
      }
      return { type: text(param.type, 'type', 32), alg: param.alg as number }
    }),
    excludeCredentials:
      options.excludeCredentials === undefined
        ? undefined
        : descriptors(options.excludeCredentials),
    authenticatorSelection: selection && {
      residentKey: optionalText(selection.residentKey, 'residentKey', 32),
      requireResidentKey: optionalBoolean(
        selection.requireResidentKey,
        'requireResidentKey',
      ),
      userVerification: optionalText(
        selection.userVerification,
        'userVerification',
        32,
      ),
    },
    credProps: optionalBoolean(options.credProps, 'credProps'),
  }
}

function getOptions(value: unknown): GetOptionsMessage {
  const options = record(value, 'options')
  return {
    rpId: optionalText(options.rpId, 'rpId', 253),
    challenge: base64url(options.challenge, 'challenge', 1, MAX_CHALLENGE),
    allowCredentials:
      options.allowCredentials === undefined
        ? undefined
        : descriptors(options.allowCredentials),
    userVerification: optionalText(
      options.userVerification,
      'userVerification',
      32,
    ),
  }
}

function descriptors(value: unknown): CredentialDescriptorMessage[] {
  return list(value, 'credentials', MAX_LIST).map((entry) => {
    const descriptor = record(entry, 'credential')
    return {
      id: base64url(descriptor.id, 'credential.id', 1, 1366),
      type: text(descriptor.type, 'credential.type', 32),
      transports:
        descriptor.transports === undefined
          ? undefined
          : list(descriptor.transports, 'transports', 16).map((transport) =>
              text(transport, 'transport', 32),
            ),
    }
  })
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidPasskeyMessage(`${name} is not an object`)
  }
  return value as Record<string, unknown>
}

function list(value: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new InvalidPasskeyMessage(`${name} is not a list of at most ${max}`)
  }
  return value
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) {
    throw new InvalidPasskeyMessage(
      `${name} is not text of at most ${max} characters`,
    )
  }
  return value
}

function optionalText(
  value: unknown,
  name: string,
  max: number,
): string | undefined {
  return value === undefined || value === null
    ? undefined
    : text(value, name, max)
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'boolean') {
    throw new InvalidPasskeyMessage(`${name} is not true or false`)
  }
  return value
}

function base64url(
  value: unknown,
  name: string,
  min: number,
  max: number,
): string {
  const encoded = text(value, name, max)
  if (encoded.length < min || !BASE64URL.test(encoded)) {
    throw new InvalidPasskeyMessage(`${name} is not base64url`)
  }
  return encoded
}
