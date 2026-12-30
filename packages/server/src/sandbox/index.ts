// The sandbox: the code that runs one deployed app.
//
// The server (src/loader.ts) loads this file into a Dynamic Worker, together with Perl (a Wasm module),
// Perl's standard library and the files of the app (app.json). There is one such Worker per app.
//
//   default  for apps that only read their files. Perl starts once and stays warm between requests
//   App      for apps that write files (all CGI apps). A Durable Object: requests run one at a time,
//            each with a fresh Perl, and the files Perl wrote are kept in the object's SQLite
import { DurableObject } from 'cloudflare:workers'
import type { Sandbox } from '@sandbox-engines/core'
import { type Files, flatten, readOnlyPerl, workspace, writablePerl } from './perl'
import { BASE_HEADER, CHECK_HEADER, ERROR_HEADER, OUTPUT_HEADER } from '../protocol'
import app from './app.json'
import { routeCgi } from './cgi'
import CGI_PL from './cgi.pl'
import { toPsgi, toResponse } from './http'
import PSGI_PL from './psgi.pl'

/** The files that were deployed. Mounted under /app or copied into the writable workspace. */
const DEPLOYED: Files = Object.fromEntries(
  Object.entries(app.files).map(([path, base64]) => [path, Uint8Array.fromBase64(base64)])
)

/** A Perl expression that evaluates to the given string. Hex keeps any content safe inside Perl source. */
const perlString = (text: string) => `pack("H*", "${new TextEncoder().encode(text).toHex()}")`

async function startPerl(perl: Sandbox, root: '/app' | '/workspace'): Promise<Sandbox> {
  const options = JSON.stringify({
    root,
    entry: app.entry,
    cgi: app.cgi,
    utc_offset: app.utcOffset,
  })
  const started = await perl.evaluate(
    `${PSGI_PL}\n${CGI_PL}\nPerlDeploy::start(${perlString(options)})`
  )
  if (!started.ok) throw new Error(started.error.message)
  return perl
}

/**
 * Runs one request in Perl. A Perl `die` becomes a 500 response and the interpreter stays usable.
 * If Wasm itself fails (out of fuel, for example), this throws and the interpreter must be thrown away.
 */
async function handle(
  perl: Sandbox,
  { psgi, body }: Awaited<ReturnType<typeof toPsgi>>,
  scriptName?: string,
  pathInfo?: string
): Promise<Response> {
  delete psgi.headers[BASE_HEADER]
  if (scriptName !== undefined)
    Object.assign(psgi, { script_name: psgi.script_name + scriptName, path: pathInfo })
  const result = await perl.evaluate(
    `PerlDeploy::handle(${perlString(JSON.stringify(psgi))}, "${body.toHex()}")`
  )
  return withOutput(
    result.ok ? toResponse(String(result.value)) : errorResponse(result.error.message),
    result
  )
}

/** Loads the app without calling it. The server asks for this right after a deploy. */
async function check(perl: Sandbox): Promise<Response> {
  const result = await perl.evaluate('PerlDeploy::load()')
  return withOutput(
    result.ok ? new Response(null, { status: 204 }) : errorResponse(result.error.message),
    result
  )
}

/** The server takes the error out of the header and logs it. Visitors only see "Internal Server Error". */
function errorResponse(message: unknown): Response {
  return new Response('Internal Server Error', {
    status: 500,
    headers: { [ERROR_HEADER]: encodeURIComponent(String(message).slice(0, 4000)) },
  })
}

function withOutput(response: Response, printed: { stdout: string; stderr: string }): Response {
  const output = [printed.stderr, printed.stdout].filter(Boolean).join('\n').trim()
  if (output) response.headers.set(OUTPUT_HEADER, encodeURIComponent(output.slice(0, 6000)))
  return response
}

function failure(error: unknown): Response {
  if (error instanceof RangeError) return new Response(error.message, { status: 413 })
  return errorResponse(error instanceof Error ? error.message : error)
}

const input = (request: Request) => toPsgi(request, request.headers.get(BASE_HEADER) ?? '')

let warm: Promise<Sandbox> | undefined

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      warm ??= readOnlyPerl(DEPLOYED).then((perl) => startPerl(perl, '/app'))
      const perl = await warm
      if (!request.headers.has(CHECK_HEADER)) return await handle(perl, await input(request))
      const response = await check(perl)
      if (!response.ok) warm = undefined // do not keep a Perl that failed to load the app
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
      const data = request.headers.has(CHECK_HEADER) ? null : await input(request)
      const before = this.files()
      let script: { script: string; pathInfo: string } | undefined
      if (app.cgi && data) {
        const route = routeCgi(new URL(request.url).pathname, before)
        if ('response' in route) return route.response
        script = route
      }
      const root = workspace(before)
      using perl = writablePerl(root)
      await startPerl(perl, '/workspace')
      if (!data) return await check(perl)
      const response = await handle(perl, data, script?.script, script?.pathInfo)
      this.save(before, flatten(root))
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
