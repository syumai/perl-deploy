/** Files ending in .bin are imported as their bytes (a "Data" module of the Cloudflare Vite plugin). */
declare module '*.bin' {
  const data: ArrayBuffer
  export default data
}

declare module '*.wasm' {
  const wasm: WebAssembly.Module
  export default wasm
}
