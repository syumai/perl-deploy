import type { Sandbox } from '@sandbox-engines/core'
import { WorkspaceDirectory, WorkspaceFile } from '@sandbox-engines/core/files'
import { invoke64 } from '@sandbox-engines/core/protobuf'
import { managedSandbox } from '@sandbox-engines/core/sandbox'
import { budget, createWasi } from '@sandbox-engines/core/wasi'
import { createSandbox } from '@sandbox-engines/perl'
import { invokePerlRaw } from '@sandbox-engines/perl/driver'
import wasm from '@sandbox-engines/perl/engine.wasm'
import stdlib from '@sandbox-engines/perl/stdlib.bin'

export type Files = Record<string, Uint8Array>

// Request bodies (up to 1 MiB) and response bodies travel as hex strings.
const limits = {
  fuel: 2e9,
  codeBytes: 4 * 1024 * 1024,
  outputBytes: 8 * 1024 * 1024,
  outputChunks: 100_000,
  resultBytes: 8 * 1024 * 1024,
  interpreterResponseBytes: 32 * 1024 * 1024,
}

export function readOnlyPerl(files: Files): Promise<Sandbox> {
  return createSandbox({ mounts: { '/app': { readonly: true, files } }, limits })
}

// createSandbox only accepts read-only mounts. For persistent apps, give the same Perl
// driver a writable WASI workspace and keep the directory so we can save its changes.
export function writablePerl(root: WorkspaceDirectory): Sandbox {
  const meter = budget(limits.fuel)
  const host = createWasi(wasm, stdlib, meter, {}, root, {
    memory64: true,
    outputBytes: limits.outputBytes,
    outputChunks: limits.outputChunks,
  })
  const instance = new WebAssembly.Instance(wasm, host.imports)
  host.wasi.initialize(instance as Parameters<typeof host.wasi.initialize>[0])
  ;(instance.exports.wasm_init as () => void)()
  // Perl 5.44's interpreter initialization method in the 0.2.3 Wasm ABI.
  const handle = invoke64(instance, 'w_0_16', [[1, '/stdlib']])[1]
  if (!handle || typeof handle !== 'bigint') throw new Error('Interpreter initialization failed')
  return managedSandbox(true, limits, (code) => {
    meter.reset(limits.fuel)
    host.resetLogs()
    const result = invokePerlRaw(instance, handle, code, limits.interpreterResponseBytes)
    if (result.ok) return result
    return { ...result, error: { name: 'PerlError', message: result.error } }
  })
}

export function workspace(files: Files): WorkspaceDirectory {
  const root = new WorkspaceDirectory(new Map())
  for (const [path, data] of Object.entries(files)) {
    const parts = path.split('/')
    if (parts.some((p) => !p || p === '.' || p === '..' || p.includes('\0')))
      throw new Error('Invalid app path')
    let dir = root
    for (const part of parts.slice(0, -1)) {
      const child = dir.contents.get(part) ?? new WorkspaceDirectory(new Map())
      if (!(child instanceof WorkspaceDirectory)) throw new Error('Invalid app directory')
      dir.contents.set(part, child)
      dir = child
    }
    const name = parts.at(-1)!
    if (dir.contents.has(name)) throw new Error('Conflicting app paths')
    dir.contents.set(name, new WorkspaceFile(data.slice()))
  }
  return root
}

export function flatten(
  dir: WorkspaceDirectory,
  prefix = '',
  files: Files = Object.create(null)
): Files {
  for (const [name, entry] of dir.contents) {
    if (entry instanceof WorkspaceDirectory) flatten(entry, `${prefix}${name}/`, files)
    else if (entry instanceof WorkspaceFile) files[prefix + name] = entry.data
  }
  return files
}
