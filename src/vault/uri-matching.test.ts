import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isExcludedSite, uriMatches } from './uri-matching'
import { UriMatchType } from './vault-item'

describe('uriMatches', () => {
  it('matches by registrable domain by default, across subdomains and schemes', () => {
    assert.equal(
      uriMatches('https://github.com', null, 'https://gist.github.com/login'),
      true,
    )
    assert.equal(uriMatches('github.com', null, 'https://github.com/'), true)
    assert.equal(
      uriMatches(
        'https://www.bbc.co.uk',
        null,
        'https://account.bbc.co.uk/signin',
      ),
      true,
    )
  })

  it('does not match look-alike or sibling-suffix domains', () => {
    assert.equal(
      uriMatches('https://github.com', null, 'https://github.com.evil.io/'),
      false,
    )
    assert.equal(
      uriMatches('https://alice.github.io', null, 'https://bob.github.io/'),
      false,
    )
  })

  it('matches by host including the port when set to Host', () => {
    assert.equal(
      uriMatches(
        'https://app.example.com:8443',
        UriMatchType.Host,
        'https://app.example.com:8443/x',
      ),
      true,
    )
    assert.equal(
      uriMatches(
        'https://app.example.com:8443',
        UriMatchType.Host,
        'https://app.example.com/x',
      ),
      false,
    )
  })

  it('honours starts-with, exact, regular expression and never', () => {
    assert.equal(
      uriMatches(
        'https://example.com/admin',
        UriMatchType.StartsWith,
        'https://example.com/admin/login',
      ),
      true,
    )
    assert.equal(
      uriMatches(
        'https://example.com/a',
        UriMatchType.Exact,
        'https://example.com/a?b',
      ),
      false,
    )
    assert.equal(
      uriMatches(
        '^https://(www\\.)?example\\.com/',
        UriMatchType.RegularExpression,
        'https://www.example.com/',
      ),
      true,
    )
    assert.equal(
      uriMatches('[', UriMatchType.RegularExpression, 'https://example.com/'),
      false,
    )
    assert.equal(
      uriMatches(
        'https://example.com',
        UriMatchType.Never,
        'https://example.com/',
      ),
      false,
    )
  })

  it('compares localhost and IP addresses by host', () => {
    assert.equal(
      uriMatches('http://localhost:3000', null, 'http://localhost:5173/'),
      true,
    )
    assert.equal(
      uriMatches('http://192.168.1.10', null, 'http://192.168.1.10:8080/'),
      true,
    )
    assert.equal(
      uriMatches('http://192.168.1.10', null, 'http://192.168.1.11/'),
      false,
    )
  })
})

describe('default match rule', () => {
  it('applies to URIs without their own match setting', () => {
    assert.equal(
      uriMatches(
        'https://example.com/admin',
        null,
        'https://example.com/admin/x',
        UriMatchType.StartsWith,
      ),
      true,
    )
    assert.equal(
      uriMatches(
        'https://example.com',
        null,
        'https://login.example.com/',
        UriMatchType.Host,
      ),
      false,
    )
    assert.equal(
      uriMatches(
        'https://example.com',
        UriMatchType.Domain,
        'https://login.example.com/',
        UriMatchType.Never,
      ),
      true,
    )
  })
})

describe('isExcludedSite', () => {
  it('matches the host and its subdomains, in any entry form', () => {
    for (const entry of [
      'example.com',
      'https://example.com/path',
      '*.example.com',
      ' Example.COM ',
    ]) {
      assert.equal(
        isExcludedSite('https://login.example.com/x', [entry]),
        true,
        entry,
      )
    }
  })

  it('does not match look-alikes or other sites', () => {
    assert.equal(
      isExcludedSite('https://notexample.com/', ['example.com']),
      false,
    )
    assert.equal(
      isExcludedSite('https://example.com.evil.io/', ['example.com']),
      false,
    )
    assert.equal(isExcludedSite('https://example.com/', ['', '   ']), false)
  })
})
