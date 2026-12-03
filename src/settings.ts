import * as vscode from 'vscode'

import { isExcludedSite } from './vault/uri-matching'
import { UriMatchType } from './vault/vault-item'

/**
 * Every user setting, read in one place with its default and limits. Settings that could weaken
 * security are `application` scoped in package.json, so a workspace cannot set them.
 */

const SECTION = 'vaultAutofill'

/** The settings section, for `onDidChangeConfiguration` checks. */
export const SETTINGS_SECTION = SECTION

/** What happens when the vault has been idle for `lockAfterIdleMinutes`. */
export type TimeoutAction = 'lock' | 'logOut'

const MATCH_NAMES: Record<string, UriMatchType> = {
  domain: UriMatchType.Domain,
  host: UriMatchType.Host,
  startsWith: UriMatchType.StartsWith,
  regularExpression: UriMatchType.RegularExpression,
  exact: UriMatchType.Exact,
  never: UriMatchType.Never,
}

function read<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration(SECTION).get<T>(key, fallback)
}

/**
 * A minutes or seconds setting kept between 0 and `max`. Node's timers cannot wait longer than
 * about 24.8 days, and a bigger value would fire at once instead.
 */
function bounded(key: string, fallback: number, max: number): number {
  const value = read<number>(key, fallback)
  return Number.isFinite(value) ? Math.min(Math.max(value, 0), max) : fallback
}

export const settings = {
  /** The user's own `bw`, or `''` to use the copy the extension downloads. */
  cliPath: (): string => read<string>('cliPath', '').trim(),
  syncIntervalMinutes: (): number => bounded('syncIntervalMinutes', 5, 1440),
  lockAfterIdleMinutes: (): number => bounded('lockAfterIdleMinutes', 30, 1440),
  stayUnlockedAfterRestart: (): boolean =>
    read('stayUnlockedAfterRestart', false),
  timeoutAction: (): TimeoutAction =>
    read<string>('timeoutAction', 'lock') === 'logOut' ? 'logOut' : 'lock',
  copyTotpAfterFill: (): boolean => read('copyTotpAfterFill', true),
  clearClipboardSeconds: (): number =>
    bounded('clearClipboardSeconds', 60, 3600),
  showFillButton: (): boolean => read('showFillButton', true),
  passkeysEnabled: (): boolean => read('passkeys.enabled', true),
  verificationMinutes: (): number =>
    bounded('passkeys.verificationMinutes', 5, 60),
  hideElectronFromSites: (): boolean => read('hideElectronFromSites', true),

  /** The match rule for saved URIs that have none of their own (Bitwarden's "default URI match detection"). */
  defaultUriMatch: (): UriMatchType =>
    MATCH_NAMES[read<string>('defaultUriMatch', 'domain')] ??
    UriMatchType.Domain,

  /**
   * Whether the extension should stay out of a page entirely: no fill button, no fills and no
   * passkeys. An entry matches its own hostname and every subdomain of it.
   */
  isExcluded(pageUrl: string): boolean {
    return isExcludedSite(pageUrl, read<string[]>('excludedDomains', []))
  },
}
