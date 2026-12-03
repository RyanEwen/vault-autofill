import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { mentionsElectron, withoutElectron } from './user-agent'

const vscodeUserAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Code/1.149.0 Chrome/150.0.7871.250 Electron/43.8.13 Safari/537.36'

describe('withoutElectron', () => {
  it("removes only Electron's token from VS Code's user agent", () => {
    const { userAgent } = withoutElectron(vscodeUserAgent)
    assert.equal(
      userAgent,
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Code/1.149.0 Chrome/150.0.7871.250 Safari/537.36',
    )
    assert.equal(mentionsElectron(userAgent), false)
  })

  it('removes an Electron brand from client hints and keeps the rest', () => {
    const { userAgentMetadata } = withoutElectron(vscodeUserAgent, {
      brands: [
        { brand: 'Chromium', version: '150' },
        { brand: 'Electron', version: '43' },
      ],
      fullVersionList: [{ brand: 'Chromium', version: '150.0.7871.250' }],
      platform: 'Windows',
      platformVersion: '19.0.0',
      architecture: 'x86',
      model: '',
      mobile: false,
    })
    assert.deepEqual(userAgentMetadata?.brands, [
      { brand: 'Chromium', version: '150' },
    ])
    assert.equal(userAgentMetadata?.platform, 'Windows')
  })

  it('leaves a browser that never mentioned Electron alone', () => {
    const chrome =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'
    assert.equal(mentionsElectron(chrome), false)
    assert.equal(withoutElectron(chrome).userAgent, chrome)
  })
})
