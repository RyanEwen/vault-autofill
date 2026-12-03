import { parse } from 'tldts'

/**
 * Whether a page at `origin` may use passkeys scoped to `rpId`, per the WebAuthn rules for
 * relying party ids: the origin is HTTPS (or `localhost`), and `rpId` is the origin's own host or a
 * parent domain of it that is still a registrable domain, never a bare public suffix or an IP.
 *
 * Related-origin requests (one site authorizing another domain to use its passkeys) are not
 * supported; such sites fall back to their other sign-in methods.
 *
 * @param rpId The relying party id the page asked for, or the default derived from its origin.
 * @param origin The page origin as the browser reports it, never as the page claims.
 */
export function isRpIdAllowedForOrigin(rpId: string, origin: string): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }

  const host = url.hostname.toLowerCase()
  const relyingParty = rpId.toLowerCase()

  if (host === 'localhost') {
    return relyingParty === 'localhost'
  }
  if (url.protocol !== 'https:') {
    return false
  }

  const parsedHost = parse(host, { allowPrivateDomains: true })
  const parsedRp = parse(relyingParty, { allowPrivateDomains: true })
  if (
    parsedHost.isIp ||
    parsedRp.isIp ||
    !parsedRp.domain ||
    !parsedHost.domain
  ) {
    return false
  }
  if (parsedRp.domain !== parsedHost.domain) {
    return false
  }
  return host === relyingParty || host.endsWith(`.${relyingParty}`)
}

/** The relying party id a page gets when it does not name one: its own hostname. */
export function defaultRpId(origin: string): string {
  return new URL(origin).hostname.toLowerCase()
}
