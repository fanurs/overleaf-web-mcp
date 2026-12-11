import { CookieJar } from 'tough-cookie'

import { McpError } from '../../src/core/errors.js'
import { FifoQueue } from '../../src/core/queue.js'
import { importSession } from './cookies.js'
import { decryptSession, encryptSession, type EncryptedSession } from './crypto.js'
import { boundedJson, json } from './http.js'
import { readLoginHistory } from './login-history.js'
import { runProbe } from './probe.js'
import { remoteMcpHandler, type RemoteTool } from '../../src/mcp/remote.js'
import { OPERATIONS } from '../../src/contracts/operations.js'
import { parseOperationInput } from '../../src/contracts/parse.js'
import { readBoundedBody } from '../../src/core/bounded-body.js'
import { createCloudRuntime } from './runtime.js'
import { runEditTest, type EditTestResult } from './self-test.js'
import { listGitProject, parseGitProject, withGitSnapshot, type GitProject } from './git-project.js'
import { decodeGitPng, gitImagePath, MAX_PNG_BYTES } from './git-image.js'
import { openViewLink } from './view-link.js'

const viewerTools = new Set<RemoteTool>([
  'list_projects',
  'get_project_tree',
  'read_file',
  'get_full_document',
  'get_sections',
  'get_section_content',
])

interface WebSession {
  access?: 'view-link'
  jar: string
  projectId: string
  verifiedAt?: number
  editTest?: EditTestResult
}

type SessionData = WebSession | (GitProject & { verifiedAt: number; writeVerifiedAt?: number; editTest?: never })

const gitWrites = new Set<RemoteTool>(['create_file', 'write_file', 'write_section'])

export interface SessionStorage {
  get(key: string): Promise<EncryptedSession | undefined>
  put(key: string, value: EncryptedSession): Promise<unknown>
  delete(key: string): Promise<unknown>
}

const SAFE_CODES = new Set([
  'BODY_REQUIRED',
  'BODY_TOO_LARGE',
  'SESSION_TOO_LARGE',
  'SESSION_EMPTY',
  'PROJECT_ID_INVALID',
  'GIT_URL_INVALID',
  'GIT_TOKEN_REQUIRED',
  'VIEW_LINK_INVALID',
  'VIEW_LINK_UNAVAILABLE',
  'ROOT_DOCUMENT_MISSING',
  'NO_READABLE_DOCUMENT',
  'SESSION_KEY_INVALID',
])

/** Serialized access avoids a refresh overwriting a new login or undoing an unlink. */
export class SessionController {
  readonly #queue = new FifoQueue()

  constructor(
    private readonly storage: SessionStorage,
    private readonly secret: string,
    private readonly owner: string,
    private readonly probe = runProbe
  ) {}

  async #save(data: SessionData): Promise<void> {
    await this.storage.put('session', await encryptSession(JSON.stringify(data), this.secret, this.owner))
  }

  async #load(): Promise<SessionData | undefined> {
    const saved = await this.storage.get('session')
    return saved ? (JSON.parse(await decryptSession(saved, this.secret, this.owner)) as SessionData) : undefined
  }

  async #remote(request: Request): Promise<Response> {
    // Stateless HTTP only; no idle SSE, subscriptions or request batches that could race writes.
    if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED' }, 405)
    if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
      return json({ code: 'JSON_REQUIRED' }, 415)
    const parsed = await boundedJson(request, 262144)
    if (Array.isArray(parsed)) return json({ code: 'BATCH_NOT_SUPPORTED' }, 400)
    const handler = remoteMcpHandler({
      status: async () => {
        const data = await this.#load()
        return {
          linked: !!data,
          projectId: data?.projectId,
          access: data?.access,
          readVerifiedAt: data?.verifiedAt,
          editingVerified: data?.access === 'git' ? !!data.writeVerifiedAt : data?.editTest?.status === 'passed',
          ...(data?.access === 'git'
            ? { gitEditing: 'untracked', compilationAvailable: false, gitPngCreateMaxBytes: MAX_PNG_BYTES }
            : {}),
          cloudBrowserSeconds: 0,
          setupUrl: 'https://overleaf-mcp.fanurs.com/connect',
        }
      },
      call: async (name: RemoteTool, input: unknown) => {
        const data = await this.#load()
        if (!data) throw new McpError('AUTH_EXPIRED', 'No Overleaf session is saved. Open the connection setup page.')
        if (name === 'read_file' && input && typeof input === 'object' && 'byteOffset' in input) {
          if (data.access !== 'git')
            throw new McpError('INVALID_ARGUMENT', 'Asset byte ranges require a Git connection.')
          const { byteOffset, ...fileInput } = input
          if (typeof byteOffset !== 'number' || !Number.isSafeInteger(byteOffset) || byteOffset < 0)
            throw new McpError('INVALID_ARGUMENT', 'Invalid asset byte offset.')
          const file = parseOperationInput('read_file', fileInput)
          if (file.projectId !== data.projectId)
            throw new McpError('POLICY_DENIED', 'Only the selected project can be read.')
          return await withGitSnapshot(data, s => s.read_file(file, byteOffset))
        }
        let imageRequest: { encoded: unknown } | undefined
        if (name === 'create_file' && input && typeof input === 'object' && 'imageBase64' in input) {
          if (data.access !== 'git') throw new McpError('POLICY_DENIED', 'Image creation requires a Git connection.')
          const { imageBase64, ...rest } = input
          if ('content' in rest) throw new McpError('INVALID_ARGUMENT', 'Choose text content or a PNG image.')
          imageRequest = { encoded: imageBase64 }
          input = rest
        }
        const parsedInput = parseOperationInput(name, input)
        if ('localPath' in parsedInput) throw new McpError('POLICY_DENIED', 'Server disk paths are not available.')
        if (data.access === 'git') {
          if (name === 'list_projects')
            return await listGitProject(data, parseOperationInput(name, input), !!data.writeVerifiedAt)
          if (!('projectId' in parsedInput) || parsedInput.projectId !== data.projectId)
            throw new McpError('POLICY_DENIED', 'Only the connected project is accessible.')
          if (!viewerTools.has(name) && !gitWrites.has(name))
            throw new McpError('POLICY_DENIED', 'The Git connection supports document reads and untracked edits only.')
          if ('writeMode' in parsedInput && parsedInput.writeMode === 'tracked')
            throw new McpError('REVIEW_UNSUPPORTED', 'Git does not support tracked changes.')
          let png: { file: ReturnType<typeof parseOperationInput<'create_file'>>; bytes: Uint8Array } | undefined
          if (imageRequest) {
            const file = parseOperationInput('create_file', input)
            gitImagePath(file.filePath)
            png = { file, bytes: decodeGitPng(imageRequest.encoded) }
          }
          let verified = false
          const result = await withGitSnapshot(
            data,
            async snapshot => {
              if (png) return await snapshot.createPng(png.file, png.bytes)
              if (!Object.hasOwn(snapshot, name)) throw new McpError('POLICY_DENIED', 'Unsupported Git operation.')
              const call = snapshot[name as keyof typeof snapshot] as (args: unknown) => Promise<unknown>
              return await call(parsedInput)
            },
            gitWrites.has(name)
              ? () => {
                  verified = true
                }
              : undefined
          )
          if (verified && !data.writeVerifiedAt) await this.#save({ ...data, writeVerifiedAt: Date.now() })
          return result
        }
        if (data.access === 'view-link' && !viewerTools.has(name))
          throw new McpError('POLICY_DENIED', 'Only reading is enabled for this connection.')
        if (!('readOnlyHint' in OPERATIONS[name].annotations) && data.editTest?.status !== 'passed') {
          throw new McpError(
            'POLICY_DENIED',
            'Complete the disposable editing test on the setup page before editing or compiling through ChatGPT.'
          )
        }
        const jar = await CookieJar.deserialize(data.jar)
        let runtime: Awaited<ReturnType<typeof createCloudRuntime>> | undefined
        try {
          runtime = await createCloudRuntime(jar, data.projectId, data.access === 'view-link')
          const call = runtime.service[name] as (args: unknown) => Promise<unknown>
          return await call(parsedInput)
        } finally {
          await runtime?.close()
          await this.#save({ ...data, jar: JSON.stringify(await jar.serialize()) })
        }
      },
    })
    try {
      const response = await handler.fetch(request, { parsedBody: parsed })
      // Draining the single exchange also waits for legacy SSE completion before releasing the
      // owner's FIFO lock. No live Overleaf runtime or response stream survives the request.
      const body = response.body ? await readBoundedBody(response.body, 2 * 1024 * 1024) : undefined
      if (body?.truncated) return json({ code: 'RESULT_TOO_LARGE', retryable: false }, 413)
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'no-store')
      return new Response(body ? Uint8Array.from(body.bytes).buffer : null, { status: response.status, headers })
    } finally {
      await handler.close()
    }
  }

  async handle(request: Request): Promise<Response> {
    return await this.#queue.run(async () => {
      try {
        const path = new URL(request.url).pathname
        if (path === '/mcp') return await this.#remote(request)
        if (request.method === 'GET' && path === '/api/status') {
          const data = await this.#load()
          return json({
            linked: !!data,
            mode: 'remote-mcp',
            projectId: data?.projectId,
            verifiedAt: data?.verifiedAt,
            access: data?.access,
            editTest: data?.editTest,
            ...(data?.access === 'git' ? { writeVerifiedAt: data.writeVerifiedAt } : {}),
            hostedLogin: false,
            usage: await readLoginHistory(this.storage, this.secret, this.owner),
            serverTime: Date.now(),
          })
        }
        if (request.method === 'GET' && path === '/api/login/history') {
          const response = json({ sessions: await readLoginHistory(this.storage, this.secret, this.owner, true) })
          response.headers.set('Content-Disposition', 'attachment; filename=overleaf-login-usage.json')
          return response
        }
        // Old tabs and direct calls cannot restart the retired browser flow.
        if (path.startsWith('/api/login/')) return json({ code: 'HOSTED_LOGIN_RETIRED' }, 410)
        if (request.method !== 'POST') return json({ code: 'NOT_FOUND' }, 404)
        if (path === '/api/unlink') {
          await this.storage.delete('session')
          return json({ linked: false })
        }
        if (path === '/api/git-link') {
          const project = parseGitProject(await boundedJson(request, 2048))
          await withGitSnapshot(project, snapshot => snapshot.probe())
          await this.#save({ ...project, verifiedAt: Date.now() })
          return json({ linked: true, verified: true, access: 'git' })
        }
        if (path === '/api/view-link') {
          const input = await boundedJson(request, 2048)
          const { jar, projectId } = await openViewLink(
            input && typeof input === 'object' && 'url' in input ? input.url : undefined
          )
          await this.probe(jar, projectId, true)
          await this.#save({
            access: 'view-link',
            projectId,
            jar: JSON.stringify(await jar.serialize()),
            verifiedAt: Date.now(),
          })
          return json({ linked: true, verified: true, access: 'view-link' })
        }
        if (path === '/api/link') {
          const input = await boundedJson(request)
          if (typeof input !== 'object' || input === null) return json({ code: 'INVALID_INPUT' }, 400)
          const { cookies, projectId } = input as Record<string, unknown>
          if (typeof cookies !== 'string' || typeof projectId !== 'string' || !/^[a-f0-9]{24}$/u.test(projectId)) {
            return json({ code: 'INVALID_INPUT' }, 400)
          }
          const jar = await importSession(cookies)
          await this.#save({ jar: JSON.stringify(await jar.serialize()), projectId })
          return json({ linked: true, verified: false })
        }
        if (path === '/api/probe') {
          const saved = await this.storage.get('session')
          if (!saved) return json({ code: 'SESSION_REQUIRED' }, 409)
          const data = JSON.parse(await decryptSession(saved, this.secret, this.owner)) as SessionData
          if (data.access === 'git') {
            const result = await withGitSnapshot(data, snapshot => snapshot.probe())
            await this.#save({ ...data, verifiedAt: Date.now() })
            return json(result)
          }
          const jar = await CookieJar.deserialize(data.jar)
          try {
            const result = await this.probe(jar, data.projectId, data.access === 'view-link')
            data.verifiedAt = Date.now()
            return json(result)
          } finally {
            // Preserve any renewed cookies even when a later protocol step failed.
            await this.#save({ ...data, jar: JSON.stringify(await jar.serialize()) })
          }
        }
        if (path === '/api/edit-test') {
          const data = await this.#load()
          if (!data) return json({ code: 'SESSION_REQUIRED' }, 409)
          if (data.access === 'git')
            return json({ protocol: 'git', editing: 'untracked', verified: !!data.writeVerifiedAt })
          if (data.access === 'view-link') return json({ code: 'VIEW_ONLY' }, 403)
          if (data.editTest?.status === 'passed') return json(data.editTest)
          if (data.editTest && !data.editTest.trashed)
            return json({ code: 'TEST_REVIEW_REQUIRED', editTest: data.editTest }, 409)
          const jar = await CookieJar.deserialize(data.jar)
          try {
            return json(
              await runEditTest(jar, async result => {
                data.editTest = { ...result }
                await this.#save(data)
              })
            )
          } finally {
            await this.#save({ ...data, jar: JSON.stringify(await jar.serialize()) })
          }
        }
        return json({ code: 'NOT_FOUND' }, 404)
      } catch (error) {
        // Do not forward upstream messages, stack traces, filenames, tokens, or document text.
        const code =
          error instanceof McpError
            ? error.code
            : error instanceof Error && SAFE_CODES.has(error.message)
              ? error.message
              : new URL(request.url).pathname.startsWith('/api/login/')
                ? 'HISTORY_UNAVAILABLE'
                : 'PROBE_FAILED'
        return json(
          new URL(request.url).pathname === '/mcp'
            ? { code: 'MCP_REQUEST_FAILED', retryable: false }
            : { code, changedDocuments: false },
          400
        )
      }
    })
  }
}
