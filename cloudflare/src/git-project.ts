import fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as git from 'isomorphic-git'

import type { OperationInput } from '../../src/contracts/operations.js'
import { readBoundedBody } from '../../src/core/bounded-body.js'
import { McpError } from '../../src/core/errors.js'
import { decodeUtf8Text } from '../../src/core/local-file.js'
import { AccessPolicy } from '../../src/core/policy.js'
import { normalizeLf } from '../../src/core/text.js'
import { AccountApi } from '../../src/overleaf/account.js'
import { SectionsApi } from '../../src/overleaf/sections-api.js'
import { isTextFileName } from '../../src/overleaf/sync.js'
import { normalizeProjectPath, type ProjectEntity } from '../../src/overleaf/tree.js'

export interface GitProject {
  access: 'git'
  projectId: string
  token: string
}

export function parseGitProject(input: unknown): GitProject {
  if (!input || typeof input !== 'object' || !('url' in input) || typeof input.url !== 'string')
    throw new Error('GIT_URL_INVALID')
  const match = /^(?:git\s+clone\s+)?https:\/\/(?:git@)?git\.overleaf\.com\/([a-f0-9]{24})\/?$/u.exec(input.url.trim())
  if (!match) throw new Error('GIT_URL_INVALID')
  if (!('token' in input) || typeof input.token !== 'string' || !/^[!-~]{1,512}$/u.test(input.token.trim()))
    throw new Error('GIT_TOKEN_REQUIRED')
  return { access: 'git', projectId: match[1]!, token: input.token.trim() }
}

// Credentials are attached only to these two read-only smart-HTTP endpoints. The
// library never receives them in its URL, repository configuration or diagnostics.
function repositoryUrl(project: GitProject): string {
  if (!/^[a-f0-9]{24}$/u.test(project.projectId)) throw new McpError('INVALID_ARGUMENT', 'Invalid project ID.')
  return 'https://git.overleaf.com/' + project.projectId
}

function gitTransport(project: GitProject, url: string): git.HttpClient {
  const signal = AbortSignal.timeout(45000)
  let advertisement: Uint8Array | undefined
  return {
    async request(request) {
      const discovery = request.method === 'GET' && request.url === url + '/info/refs?service=git-upload-pack'
      if (!discovery && !(request.method === 'POST' && request.url === url + '/git-upload-pack'))
        throw new McpError('POLICY_DENIED', 'Unexpected Git endpoint.')
      const type = discovery ? 'application/x-git-upload-pack-advertisement' : 'application/x-git-upload-pack-result'
      let bytes = discovery ? advertisement : undefined
      if (!bytes) {
        const headers = new Headers(request.headers)
        headers.set('Authorization', 'Basic ' + btoa('git:' + project.token))
        const parts: ArrayBuffer[] = []
        if (request.body) for await (const part of request.body) parts.push(Uint8Array.from(part).buffer)
        const response = await fetch(request.url, {
          method: discovery ? 'GET' : 'POST',
          headers,
          redirect: 'manual',
          signal,
          ...(parts.length ? { body: new Blob(parts) } : {}),
        })
        if (!response.ok || !response.body || response.headers.get('Content-Type')?.split(';')[0] !== type) {
          await response.body?.cancel()
          if (response.status === 401) throw new McpError('AUTH_EXPIRED', 'Overleaf rejected the Git token.')
          if (response.status === 403 || response.status === 404)
            throw new McpError('PERMISSION_DENIED', 'Overleaf denied project access.')
          if (response.status === 429) throw new McpError('RATE_LIMITED', 'Overleaf is rate limiting Git requests.')
          throw new McpError('REMOTE_ERROR', 'Overleaf did not return the requested Git response.')
        }
        const body = await readBoundedBody(response.body, discovery ? 256 * 1024 : 20 * 1024 * 1024)
        if (body.truncated) throw new McpError('DOC_TOO_LARGE', 'Git transfer exceeds the Worker read limit.')
        bytes = body.bytes
        if (discovery) advertisement = bytes
      }
      return {
        url: request.url,
        statusCode: 200,
        statusMessage: 'OK',
        headers: { 'content-type': type },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes)
            controller.close()
          },
        }).values(),
      }
    },
  }
}

async function openSnapshot(project: GitProject, dir: string) {
  const url = repositoryUrl(project)
  const http = gitTransport(project, url)
  const remote = await git.getRemoteInfo({ url, http })
  const repo = { fs, dir, cache: {} }
  await git.clone({
    ...repo,
    url,
    http,
    noCheckout: true,
    singleBranch: true,
    noTags: true,
    ...(remote.capabilities.includes('shallow') ? { depth: 1 } : {}),
  })
  const head = await git.resolveRef({ ...repo, ref: 'HEAD' })
  const { commit } = await git.readCommit({ ...repo, oid: head })
  const entries = new Map<string, ProjectEntity>()
  const blobs = new Map<string, string>()
  const pending = [{ oid: commit.tree, path: '' }]
  while (pending.length) {
    const folder = pending.pop()!
    const { tree } = await git.readTree({ ...repo, oid: folder.oid })
    for (const entry of tree) {
      if (entry.type !== 'tree' && !(entry.type === 'blob' && /^100(644|755)$/u.test(entry.mode))) continue
      const path = folder.path ? folder.path + '/' + entry.path : entry.path
      const type = entry.type === 'tree' ? 'folder' : isTextFileName(entry.path) ? 'doc' : 'file'
      entries.set(path, {
        id: 'git:' + path,
        name: entry.path,
        path,
        type,
        parentFolderId: 'git:' + folder.path,
        ...(type === 'file' ? { hash: entry.oid } : {}),
      })
      if (entries.size > 10000) throw new McpError('DOC_TOO_LARGE', 'Git tree exceeds the Worker read limit.')
      if (type === 'folder') pending.push({ oid: entry.oid, path })
      else blobs.set(path, entry.oid)
    }
  }
  const tree = {
    entities: [...entries.values()],
    trackChangesActive: null,
    hashNote: 'File hashes are Git blob IDs. Git does not report the configured compile root or track-changes state.',
  }
  async function readFile(id: string, filePath: string) {
    if (id !== project.projectId) throw new McpError('POLICY_DENIED', 'Another project is outside this connection.')
    const oid = blobs.get(normalizeProjectPath(filePath))
    if (!oid) throw new McpError('NOT_FOUND', 'File was not found in this Git revision.')
    const { blob } = await git.readBlob({ ...repo, oid })
    if (blob.length > 800000) throw new McpError('DOC_TOO_LARGE', 'File exceeds the remote text limit.')
    const text = decodeUtf8Text(blob)
    if (text === undefined || text.includes('\0'))
      throw new McpError('INVALID_ARGUMENT', 'The Git file is not UTF-8 text.')
    const content = normalizeLf(text)
    if (content.length > 200000) throw new McpError('DOC_TOO_LARGE', 'File exceeds the remote text limit.')
    return {
      content,
      revision: 'git:' + oid,
      newline: 'LF' as const,
      protocol: 'git' as const,
      trackChangesActive: null,
    }
  }
  const sections = new SectionsApi(
    { readFile, writeFile: () => Promise.reject(new McpError('POLICY_DENIED', 'Git access is read-only.')) },
    {
      getProjectTree: () => Promise.resolve(tree),
      policy: await AccessPolicy.create({ allowedProjects: [project.projectId], allowedEffects: ['overleaf-read'] }),
    }
  )
  const texFiles = tree.entities.filter(e => e.type === 'doc' && /\.tex$/iu.test(e.path))
  const defaultTex =
    entries.get('main.tex')?.type === 'doc' ? 'main.tex' : texFiles.length === 1 ? texFiles[0]!.path : undefined
  return {
    probe: async () => {
      const selected = defaultTex ?? texFiles[0]?.path ?? tree.entities.find(e => e.type === 'doc')?.path
      if (!selected) throw new Error('NO_READABLE_DOCUMENT')
      const doc = await readFile(project.projectId, selected)
      return { documentRead: true, protocol: 'git', characters: doc.content.length }
    },
    get_project_tree: () => Promise.resolve(tree),
    read_file: (a: OperationInput<'read_file'>) => readFile(a.projectId, a.filePath),
    get_full_document: (a: OperationInput<'get_full_document'>) =>
      sections.getFullDocument(a.projectId, a.rootFilePath ?? defaultTex, a.maxDepth),
    get_sections: (a: OperationInput<'get_sections'>) =>
      sections.getSections(a.projectId, a.filePath, { followIncludes: a.followIncludes }),
    get_section_content: (a: OperationInput<'get_section_content'>) =>
      sections.getSectionContent(a.projectId, a.filePath, a.sectionId, { followIncludes: a.followIncludes }),
  }
}

type Snapshot = Awaited<ReturnType<typeof openSnapshot>>

export async function withGitSnapshot<T>(project: GitProject, read: (snapshot: Snapshot) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'overleaf-read-'))
  try {
    return await read(await openSnapshot(project, dir))
  } catch (error) {
    if (error instanceof McpError || (error instanceof Error && error.message === 'NO_READABLE_DOCUMENT')) throw error
    throw new McpError('REMOTE_ERROR', 'The Overleaf Git snapshot could not be read.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function listGitProject(project: GitProject, input: OperationInput<'list_projects'>) {
  const url = repositoryUrl(project)
  await git.getRemoteInfo({ url, http: gitTransport(project, url) })
  const listing = { projects: [{ id: project.projectId, name: project.projectId, accessLevel: 'readOnly' }] }
  const account = new AccountApi({ postJson: () => Promise.resolve(listing) })
  return account.listProjects(input)
}
