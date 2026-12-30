// The sandbox: the code that runs one deployed app.
//
// The server (src/loader.ts) loads this file into a Dynamic Worker, together with Perl (a Wasm module),
// Perl's standard library and the files of the app (app.json). There is one such Worker per app.
//
//   default  for apps that only read their files. Perl starts once and stays warm between requests
//   App      for apps that write files (all CGI apps). A Durable Object: requests run one at a time,
//            each with a fresh Perl, and the files Perl wrote are kept in the object's SQLite
import { DurableObject } from 'cloudflare:workers'
import { createSandbox, createWorkspace, type Sandbox, type Workspace } from '@sandbox-engines/core'
import { perl } from '@sandbox-engines/perl'
import { exclusiveCgiPrelude } from '@sandbox-engines/perl/legacy-cgi'
import { ERROR_HEADER, OUTPUT_HEADER } from '../protocol'
import app from './app.json'
import { routeCgi } from './cgi'
import CGI_PL from './cgi.pl'
import { type PsgiInput, toPsgi, toResponse } from './http'
import PSGI_PL from './psgi.pl'

type Files = Record<string, Uint8Array>

// Request bodies (up to 1 MiB) and response bodies travel as hex strings.
const limits = {
  fuel: 2e9,
  codeBytes: 4 * 1024 * 1024,
  outputBytes: 8 * 1024 * 1024,
  outputChunks: 100_000,
  resultBytes: 8 * 1024 * 1024,
  interpreterResponseBytes: 32 * 1024 * 1024,
}

const { files, ...options } = app
const DEPLOYED: Files = Object.fromEntries(
  Object.entries(files).map(([path, base64]) => [path, Uint8Array.fromBase64(base64)])
)

/** Encode JSON as hex so arbitrary content is safe inside Perl source. */
const perlJson = (value: unknown) =>
  `pack("H*", "${new TextEncoder().encode(JSON.stringify(value)).toHex()}")`

// Prepare the source once per app, even when every request starts a new interpreter.
const START = `${PSGI_PL}\n${app.cgi ? CGI_PL : ''}\nPerlDeploy::start(${perlJson(options)})`

async function startPerl(workspace?: Workspace): Promise<Sandbox> {
  const sandbox = await createSandbox(perl, {
    mounts: { '/app': workspace ?? { readonly: true, files: DEPLOYED } },
    limits,
  })
  // Only the Durable Object serializes access to the app's files.
  const result = await sandbox.evaluate(workspace ? `${exclusiveCgiPrelude};\n${START}` : START)
  if (!result.ok) {
    sandbox.close()
    throw new Error(result.error.message)
  }
  return sandbox
}

/** A deploy check loads the app without calling it. Both paths capture Perl errors and output. */
async function run(sandbox: Sandbox, input: PsgiInput | null): Promise<Response> {
  const result = await sandbox.evaluate(
    input
      ? `PerlDeploy::handle(${perlJson(input.psgi)}, "${input.body.toHex()}")`
      : 'PerlDeploy::load()'
  )
  let response: Response
  if (!result.ok) response = errorResponse(result.error.message)
  else if (input) response = toResponse(String(result.value))
  else response = new Response(null, { status: 204 })

  const output = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
  if (output) response.headers.set(OUTPUT_HEADER, encodeURIComponent(output.slice(0, 6000)))
  return response
}

/** The server takes the error out of the header and logs it. Visitors only see "Internal Server Error". */
function errorResponse(message: unknown): Response {
  return new Response('Internal Server Error', {
    status: 500,
    headers: { [ERROR_HEADER]: encodeURIComponent(String(message).slice(0, 4000)) },
  })
}

function failure(error: unknown): Response {
  if (error instanceof RangeError) return new Response(error.message, { status: 413 })
  return errorResponse(error instanceof Error ? error.message : error)
}

let warm: Promise<Sandbox> | undefined

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      const input = await toPsgi(request)
      warm ??= startPerl()
      const response = await run(await warm, input)
      if (!input && !response.ok) warm = undefined // do not keep a Perl that failed to load the app
      return response
    } catch (error) {
      warm = undefined
      return failure(error)
    }
  },
}

export class App extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env)
    // Only what Perl wrote. `deleted` marks a deployed file that Perl removed
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS data (path TEXT PRIMARY KEY, body BLOB, deleted INTEGER NOT NULL DEFAULT 0)'
    )
  }

  async fetch(request: Request): Promise<Response> {
    try {
      // Finish request I/O before reading the snapshot so concurrent uploads cannot lose writes.
      const input = await toPsgi(request)
      const before = this.files()
      if (app.cgi && input) {
        const route = routeCgi(new URL(request.url).pathname, before)
        if ('response' in route) return route.response
        input.psgi.script_name += route.script
        input.psgi.path = route.pathInfo
      }
      const workspace = createWorkspace(before)
      using sandbox = await startPerl(workspace)
      const response = await run(sandbox, input)
      if (input) this.save(before, workspace.files())
      return response
    } catch (error) {
      return failure(error)
    }
  }

  /** The deployed files, with what Perl has written so far on top. */
  private files(): Files {
    const files = { ...DEPLOYED }
    for (const row of this.ctx.storage.sql.exec<{
      path: string
      body: ArrayBuffer
      deleted: number
    }>('SELECT path, body, deleted FROM data')) {
      if (row.deleted) delete files[row.path]
      else files[row.path] = new Uint8Array(row.body)
    }
    return files
  }

  /** Stores the difference that one run of Perl made. */
  private save(before: Files, after: Files) {
    const sql = this.ctx.storage.sql
    for (const [path, bytes] of Object.entries(after)) {
      if (before[path] && sameBytes(before[path], bytes)) continue
      sql.exec('INSERT OR REPLACE INTO data (path, body, deleted) VALUES (?, ?, 0)', path, bytes)
    }
    for (const path of Object.keys(before)) {
      if (path in after) continue
      if (path in DEPLOYED)
        sql.exec('INSERT OR REPLACE INTO data (path, body, deleted) VALUES (?, NULL, 1)', path)
      else sql.exec('DELETE FROM data WHERE path = ?', path)
    }
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}
