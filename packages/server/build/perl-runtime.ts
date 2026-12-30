import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { Plugin } from 'vite-plus'

const require = createRequire(import.meta.url)

// The Dynamic Worker imports compiled Wasm and data. The parent Worker needs both as bytes
// to pass to the loader, so give the Wasm file a .bin extension in the server build.
export function perlAssets(): Plugin {
  return {
    name: 'perl-deploy:perl-assets',
    resolveId(source) {
      if (source === './app.json') return { id: source, external: 'absolute' }
      const asset = /^(?:\.\/|@sandbox-engines\/perl\/)(engine\.wasm|stdlib\.bin)$/.exec(source)
      if (asset) return { id: `./${asset[1]}`, external: 'absolute' }
    },
    generateBundle() {
      for (const asset of ['engine.wasm', 'stdlib.bin']) {
        this.emitFile({
          type: 'asset',
          fileName: asset.replace('.wasm', '.bin'),
          source: readFileSync(require.resolve(`@sandbox-engines/perl/${asset}`)),
        })
      }
    },
  }
}
