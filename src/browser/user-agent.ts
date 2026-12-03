/**
 * Removes Electron from the identity VS Code's integrated browser gives sites.
 *
 * The integrated browser is Chromium inside Electron, and its user agent says so. Some sites read
 * "Electron" as "our own desktop app" and switch to a desktop-only sign-in flow that cannot work in
 * a browser tab (Outline sends passkey sign-ins to its desktop app this way). Without the Electron
 * token the browser presents as the Chromium it is.
 */

/** User-agent client hints, as `navigator.userAgentData.getHighEntropyValues` returns them and CDP takes them. */
export interface UserAgentMetadata {
  brands?: { brand: string; version: string }[]
  fullVersionList?: { brand: string; version: string }[]
  platform: string
  platformVersion: string
  architecture: string
  model: string
  mobile: boolean
  bitness?: string
  wow64?: boolean
}

/** The browser identity to apply with `Emulation.setUserAgentOverride`. */
export interface UserAgentOverride {
  userAgent: string
  userAgentMetadata?: UserAgentMetadata
}

const ELECTRON_TOKEN = /\s*Electron\/\S+/g

/** Whether a user agent or its hints mention Electron, so an override is needed. */
export function mentionsElectron(
  userAgent: string,
  metadata?: UserAgentMetadata,
): boolean {
  return (
    /Electron\//.test(userAgent) ||
    [...(metadata?.brands ?? []), ...(metadata?.fullVersionList ?? [])].some(
      (entry) => /electron/i.test(entry.brand),
    )
  )
}

/**
 * The same identity without Electron: the `Electron/x.y.z` token is removed from the user agent,
 * and any Electron brand from the client hints. Everything else (Chrome version, platform) stays.
 */
export function withoutElectron(
  userAgent: string,
  metadata?: UserAgentMetadata,
): UserAgentOverride {
  const cleanBrands = (list?: { brand: string; version: string }[]) =>
    list?.filter((entry) => !/electron/i.test(entry.brand))
  return {
    userAgent: userAgent
      .replace(ELECTRON_TOKEN, '')
      .replace(/\s{2,}/g, ' ')
      .trim(),
    userAgentMetadata: metadata && {
      ...metadata,
      brands: cleanBrands(metadata.brands),
      fullVersionList: cleanBrands(metadata.fullVersionList),
    },
  }
}
