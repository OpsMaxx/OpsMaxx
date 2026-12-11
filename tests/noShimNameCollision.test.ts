import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// electron-vite puts `const require = createRequire(import.meta.url)` and
// `const __dirname = ...` at the top of the main and preload bundles. A
// top-level declaration with one of those names in our own code lands in the
// same scope: Rollup renamed ours out of the way, Rolldown (vite 8) does not,
// and the app died at launch with "Identifier 'require' has already been
// declared" while typecheck, lint, build and every test passed.

const SHIMMED = ['require', '__dirname', '__filename']
const decl = new RegExp(`^(?:export\\s+)?(?:async\\s+)?(?:function\\*?|const|let|var|class)\\s+(${SHIMMED.join('|')})\\b`, 'm')

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : []
  })
}

describe('main and preload code', () => {
  it('declares nothing at top level that the bundle shim also declares', () => {
    const root = join(__dirname, '..', 'src')
    const hits = ['main', 'preload', 'shared']
      .flatMap((d) => files(join(root, d)))
      .flatMap((f) => {
        const m = readFileSync(f, 'utf8').match(decl)
        return m ? [`${f.slice(root.length + 1)}: ${m[0]}`] : []
      })
    expect(hits).toEqual([])
  })

  it('would catch the declaration that broke the launch', () => {
    expect('function require(ref, what) {').toMatch(decl)
    expect('  const x = require("y")').not.toMatch(decl)
  })
})
