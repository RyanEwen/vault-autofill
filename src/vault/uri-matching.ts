import { getDomain, getHostname } from 'tldts'

import { UriMatchType, type VaultItem } from './vault-item'

/**
 * Decides which saved logins belong to a page, following Bitwarden's URI match rules.
 *
 * The account's default match setting and equivalent-domain lists are not available through the
 * CLI, so URIs without their own match setting use the default the caller passes (the extension's
 * `defaultUriMatch` setting, base domain unless changed).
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
  defaultMatch: UriMatchType = UriMatchType.Domain,
): boolean {
  const saved = savedUri.trim()
  if (!saved) {
    return false
  }

  switch (match ?? defaultMatch) {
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
export function itemMatchesUrl(
  item: VaultItem,
  pageUrl: string,
  defaultMatch: UriMatchType = UriMatchType.Domain,
): boolean {
  return (item.login?.uris ?? []).some(
    (entry) =>
      entry.uri != null &&
      uriMatches(entry.uri, entry.match, pageUrl, defaultMatch),
  )
}

/**
 * Whether a page is on one of the user's excluded sites. An entry such as `example.com`,
 * `https://example.com/path` or `*.example.com` matches that host and every subdomain of it.
 */
export function isExcludedSite(
  pageUrl: string,
  entries: readonly string[],
): boolean {
  let host: string
  try {
    host = new URL(pageUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  return entries.some((entry) => {
    const domain = excludedDomain(entry)
    return domain !== '' && (host === domain || host.endsWith(`.${domain}`))
  })
}

/** An excluded-sites entry reduced to its host name, or `''` when it is not one. */
function excludedDomain(entry: string): string {
  const trimmed = entry.trim().toLowerCase().replace(/^\*\./, '')
  if (!trimmed) {
    return ''
  }
  try {
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
      .hostname
  } catch {
    return ''
  }
}
