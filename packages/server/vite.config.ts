import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite-plus'

export default defineConfig({
  // `vp dev` and `vp build`: the Worker (src/index.ts), described in wrangler.jsonc
  plugins: [cloudflare()],

  // `vp pack`, which runs first: the sandbox (src/sandbox/). The Worker loads it into a Dynamic Worker
  // as a string, dist/sandbox.js, and supplies the three external files at runtime.
  pack: {
    entry: { sandbox: 'src/sandbox/index.ts' },
    platform: 'neutral',
    target: 'esnext',
    dts: false,
    outExtensions: () => ({ js: '.js' }),
    loader: { '.pl': 'text' },
    // Keep imports like ./engine.wasm relative to sandbox.js, even inside the Perl package.
    inputOptions: { makeAbsoluteExternalsRelative: false },
    deps: {
      onlyBundle: false,
      neverBundle: ['cloudflare:workers', './engine.wasm', './stdlib.bin', './app.json'],
    },
  },
})
