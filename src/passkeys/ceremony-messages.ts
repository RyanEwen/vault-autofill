/**
 * Messages between the passkey script in the page and the extension. Binary values are base64url
 * text, since messages cross as JSON. Shared by both sides, so it holds types only.
 */

export interface CredentialDescriptorMessage {
  id: string
  type: string
  transports?: string[]
}

/** The parts of `PublicKeyCredentialCreationOptions` the authenticator uses. */
export interface CreateOptionsMessage {
  rp: { id?: string; name: string }
  user: { id: string; name: string; displayName: string }
  challenge: string
  pubKeyCredParams: { type: string; alg: number }[]
  excludeCredentials?: CredentialDescriptorMessage[]
  authenticatorSelection?: {
    residentKey?: string
    requireResidentKey?: boolean
    userVerification?: string
  }
  credProps?: boolean
}

/** The parts of `PublicKeyCredentialRequestOptions` the authenticator uses. */
export interface GetOptionsMessage {
  rpId?: string
  challenge: string
  allowCredentials?: CredentialDescriptorMessage[]
  userVerification?: string
}

export type PageToHostPasskeyMessage =
  | { kind: 'create'; requestId: string; options: CreateOptionsMessage }
  | { kind: 'get'; requestId: string; options: GetOptionsMessage }
  | { kind: 'abort'; requestId: string }

export interface CreatedCredentialMessage {
  type: 'create'
  id: string
  clientDataJSON: string
  attestationObject: string
  authenticatorData: string
  publicKey: string
  publicKeyAlgorithm: number
  transports: string[]
  credProps?: { rk: boolean }
}

export interface AssertedCredentialMessage {
  type: 'get'
  id: string
  clientDataJSON: string
  authenticatorData: string
  signature: string
  userHandle: string | null
}

/**
 * The extension's answer. `fallback` hands the request back to the browser's own WebAuthn, for
 * when the user picks another method or passkeys are turned off.
 */
export type HostToPagePasskeyMessage =
  | {
      outcome: 'credential'
      credential: CreatedCredentialMessage | AssertedCredentialMessage
    }
  | { outcome: 'error'; name: string; message: string }
  | { outcome: 'fallback' }
