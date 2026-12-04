import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// ssh2's native crypto binding must actually be built.
//
// 0.66.0 shipped without it on every platform, and nothing failed. The tar 8
// override (for the advisories against tar 7) reached node-gyp, whose header
// download fed tar 7's writable extract stream and died with "extract needs
// input or file". ssh2 builds sshcrypto.node, and cpu-features its addon, as
// OPTIONAL install steps, so the failure was swallowed, @electron/rebuild found
// nothing to rebuild, and the installers carried ssh2's slower JavaScript
// fallback. The only trace was Defender scanning 18 files instead of 20.
//
// The fix is patches/node-gyp+<version>.patch, which feeds the download to tar
// 8 as `input`. patch-package runs in the ROOT postinstall, after ssh2's own
// install script has already failed, so the postinstall also rebuilds ssh2 and
// cpu-features. Without that rebuild the patch fixes nothing on a fresh
// `npm ci` -- measured with an empty node-gyp header cache, which CI always has.
//
// This runs after `npm ci` in CI's check job, which is where the compile
// happens, so a repeat fails the pull request instead of a release.

const require = createRequire(import.meta.url)

describe("ssh2's native crypto", () => {
  it('was compiled at install time, not silently skipped', () => {
    const crypto = require('ssh2/lib/protocol/crypto.js') as { bindingAvailable: boolean }
    expect(
      crypto.bindingAvailable,
      'ssh2/lib/protocol/crypto/build/Release/sshcrypto.node is missing: its node-gyp build failed during npm install. Run `npm rebuild ssh2 --foreground-scripts` to see why.'
    ).toBe(true)
  })

  it('has the node-gyp patch for the node-gyp that is installed', () => {
    const { version } = require('node-gyp/package.json') as { version: string }
    expect(
      existsSync(`patches/node-gyp+${version}.patch`),
      `node-gyp is at ${version} with no patches/node-gyp+${version}.patch: its header download breaks on tar 8.`
    ).toBe(true)
  })

  it('rebuilds the native modules after the patch is applied', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }
    expect(scripts.postinstall).toMatch(/^patch-package && npm rebuild ssh2 cpu-features$/)
  })
})
