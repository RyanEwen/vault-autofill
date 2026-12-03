import { getDomain, getHostname } from 'tldts'

import { UriMatchType, type VaultItem } from './vault-item'

/**
 * Decides which saved logins belong to a page, following Bitwarden's URI match rules.
 *
 * Limits compared with Bitwarden's own clients: the account's default match setting and its
 * equivalent-domain lists are not available through the CLI, so an item with no explicit match
 * setting is matched by base domain, which is Bitwarden's out-of-the-box default.
 */

/** Bitwarden treats a saved URI with no scheme as `http://`. */
function withScheme(uri: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(uri) ? uri : `http://${uri}`
}

/** Hostname plus port, the comparison Bitwarden's "Host" setting uses. */
function hostWithPort(url: string): string | undefined {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return undefined
  }
}

/** The registrable domain (`mail.example.co.uk` gives `example.co.uk`); for IPs and `localhost`, the hostname. */
export function baseDomain(url: string): string | undefined {
  const hostname = getHostname(url)
  if (!hostname) {
    return undefined
  }
  return getDomain(url, { allowPrivateDomains: true }) ?? hostname.toLowerCase()
}

/**
 * Whether one saved URI matches the page.
 *
 * @param savedUri The URI as stored on the item.
 * @param match The item's match setting for this URI (`null` for the default).
 * @param pageUrl The page's full URL, as reported by the browser, never by the page.
 */
export function uriMatches(
  savedUri: string,
  match: UriMatchType | null,
  pageUrl: string,
): boolean {
  const saved = savedUri.trim()
  if (!saved) {
    return false
  }

  switch (match ?? UriMatchType.Domain) {
    case UriMatchType.Domain: {
      const savedDomain = baseDomain(withScheme(saved))
      return savedDomain !== undefined && savedDomain === baseDomain(pageUrl)
    }
    case UriMatchType.Host: {
      const savedHost = hostWithPort(withScheme(saved))
      return savedHost !== undefined && savedHost === hostWithPort(pageUrl)
    }
    case UriMatchType.StartsWith:
      return pageUrl.startsWith(saved)
    case UriMatchType.Exact:
      return pageUrl === saved
    case UriMatchType.RegularExpression:
      try {
        return new RegExp(saved, 'i').test(pageUrl)
      } catch {
        return false
      }
    case UriMatchType.Never:
      return false
  }
  return false
}

/** Whether any of the item's saved URIs matches the page. */
export function itemMatchesUrl(item: VaultItem, pageUrl: string): boolean {
  return (item.login?.uris ?? []).some(
    (entry) => entry.uri != null && uriMatches(entry.uri, entry.match, pageUrl),
  )
}
