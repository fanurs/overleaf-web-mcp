import fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import * as git from 'isomorphic-git'

import type { OperationInput } from '../../src/contracts/operations.js'
import { readBoundedBody } from '../../src/core/bounded-body.js'
import { McpError } from '../../src/core/errors.js'
import { decodeUtf8Text } from '../../src/core/local-file.js'
import { AccessPolicy } from '../../src/core/policy.js'
import { normalizeLf } from '../../src/core/text.js'
import { applyTextEdits } from '../../src/core/text-edits.js'
import type { WriteMode } from '../../src/overleaf/documents.js'
import { changeGitTree, gitRevision, gitTextPath, pushGitDocument, validateGitRevision } from './git-write.js'
import { base64 } from './crypto.js'
import { gitImagePath } from './git-image.js'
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

// Each transport is bound to one Git service on the selected project. The
// library never receives them in its URL, repository configuration or diagnostics.
function repositoryUrl(project: GitProject): string {
  if (!/^[a-f0-9]{24}$/u.test(project.projectId)) throw new McpError('INVALID_ARGUMENT', 'Invalid project ID.')
  return 'https://git.overleaf.com/' + project.projectId
}

function gitTransport(
  project: GitProject,
  url: string,
  service: 'git-upload-pack' | 'git-receive-pack' = 'git-upload-pack',
  onSend?: () => void
): git.HttpClient {
  const signal = AbortSignal.timeout(45000)
  let advertisement: Uint8Array | undefined
  return {
    async request(request) {
      const discovery = request.method === 'GET' && request.url === url + '/info/refs?service=' + service
      if (!discovery && !(request.method === 'POST' && request.url === url + '/' + service))
        throw new McpError('POLICY_DENIED', 'Unexpected Git endpoint.')
      const type = 'application/x-' + service + (discovery ? '-advertisement' : '-result')
      let bytes = discovery ? advertisement : undefined
      if (!bytes) {
        const headers = new Headers(request.headers)
        headers.set('Authorization', 'Basic ' + btoa('git:' + project.token))
        const parts: ArrayBuffer[] = []
        let size = 0
        if (request.body)
          for await (const part of request.body) {
            size += part.byteLength
            if (size > 20 * 1024 * 1024) throw new McpError('DOC_TOO_LARGE', 'Git transfer exceeds the Worker limit.')
            parts.push(Uint8Array.from(part).buffer)
          }
        if (!discovery) onSend?.()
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

async function cloneTip(project: GitProject, dir: string) {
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
  return { url, repo, head }
}

async function inTemporaryRepo<T>(run: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'overleaf-git-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function openSnapshot(project: GitProject, dir: string, onWriteVerified?: () => void) {
  const { url, repo, head } = await cloneTip(project, dir)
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
    const path = normalizeProjectPath(filePath)
    const oid = blobs.get(path)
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
      revision: gitRevision(id, path, oid),
      newline: 'LF' as const,
      protocol: 'git' as const,
      trackChangesActive: null,
    }
  }
  // Git is also the source of the original figures when a client builds the paper locally.
  async function readProjectFile(input: OperationInput<'read_file'>, byteOffset?: number) {
    if (input.projectId !== project.projectId)
      throw new McpError('POLICY_DENIED', 'Another project is outside this connection.')
    const path = normalizeProjectPath(input.filePath)
    const assetTypes: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.pdf': 'application/pdf',
    }
    const mimeType = assetTypes[extname(path).toLowerCase()]
    if (!mimeType) {
      if (byteOffset !== undefined) throw new McpError('INVALID_ARGUMENT', 'Byte offsets apply only to project assets.')
      return await readFile(input.projectId, path)
    }
    const oid = blobs.get(path)
    if (!oid) throw new McpError('NOT_FOUND', 'Project asset was not found.')
    const { blob } = await git.readBlob({ ...repo, oid })
    const start = byteOffset ?? 0
    if (!Number.isSafeInteger(start) || start < 0 || start > blob.byteLength)
      throw new McpError('INVALID_ARGUMENT', 'Asset offset is outside the file.')
    const end = Math.min(start + 96 * 1024, blob.byteLength)
    return {
      content: base64(blob.subarray(start, end)),
      encoding: 'base64' as const,
      mimeType,
      byteOffset: start,
      totalBytes: blob.byteLength,
      ...(end < blob.byteLength ? { nextByteOffset: end } : {}),
      revision: gitRevision(input.projectId, path, oid),
      protocol: 'git' as const,
      trackChangesActive: null,
    }
  }
  function assertWrite(id: string, mode?: WriteMode) {
    if (!onWriteVerified || id !== project.projectId)
      throw new McpError('POLICY_DENIED', 'Only the selected project can be edited.')
    if (mode === 'tracked') throw new McpError('REVIEW_UNSUPPORTED', 'Git cannot record Overleaf tracked changes.')
  }
  async function storeText(path: string, text: string, original?: string) {
    const content = normalizeLf(text)
    if (content.length > 200000) throw new McpError('DOC_TOO_LARGE', 'The text exceeds the Git document limit.')
    const blob = new TextEncoder().encode(content)
    if (content.includes('\0') || new TextDecoder('utf-8', { ignoreBOM: true }).decode(blob) !== content)
      throw new McpError('INVALID_ARGUMENT', 'Expected valid UTF-8 document text.')
    return await storeBlob(path, blob, original)
  }
  async function storeBlob(path: string, blob: Uint8Array, original?: string) {
    const oid = await git.writeBlob({ ...repo, blob })
    const response = {
      revision: gitRevision(project.projectId, path, oid),
      protocol: 'git' as const,
      trackChangesActive: null,
      writeMode: 'untracked' as const,
    }
    if (oid === original) {
      const branch = await git.currentBranch({ ...repo, fullname: true })
      const refs = await git.listServerRefs({
        url,
        http: gitTransport(project, url, 'git-receive-pack'),
        forPush: true,
        protocolVersion: 1,
      })
      if (!refs.some(ref => ref.ref === branch && ref.oid === head))
        throw new McpError('REVISION_CONFLICT', 'The project changed. Read the document again.')
      return response
    }
    const root = await changeGitTree(repo, commit.tree, path, oid, original)
    const outcome = await pushGitDocument({
      repo,
      url,
      head,
      tree: root,
      transport: onSend => gitTransport(project, url, 'git-receive-pack', onSend),
      async verify(branch, pushed) {
        const refs = await git.listServerRefs({
          url,
          http: gitTransport(project, url),
          protocolVersion: 1,
          prefix: branch,
        })
        if (refs.some(ref => ref.ref === branch && ref.oid === pushed)) return true
        // A later commit or an Overleaf-generated commit can still contain the requested blob.
        return await inTemporaryRepo(async verifyDir => {
          const latest = await cloneTip(project, verifyDir)
          try {
            const observed = await git.readBlob({ ...latest.repo, oid: latest.head, filepath: path })
            return observed.oid === oid
          } catch (error) {
            if (error instanceof git.Errors.NotFoundError) return false
            throw error
          }
        })
      },
    })
    onWriteVerified?.()
    return { ...response, ...outcome }
  }
  async function writeFile(id: string, filePath: string, revision: string, content: string, mode?: WriteMode) {
    assertWrite(id, mode)
    const path = gitTextPath(filePath)
    validateGitRevision(revision)
    const original = blobs.get(path)
    if (!original || gitRevision(id, path, original) !== revision)
      throw new McpError('REVISION_CONFLICT', 'Read the current revision of the target document.')
    // A text extension alone does not make an existing binary blob safe to replace.
    await readFile(id, path)
    return await storeText(path, content, original)
  }
  const sections = new SectionsApi(
    { readFile, writeFile, validateRevision: validateGitRevision },
    {
      getProjectTree: () => Promise.resolve(tree),
      policy: await AccessPolicy.create({
        allowedProjects: [project.projectId],
        allowedEffects: onWriteVerified ? ['overleaf-read', 'overleaf-write'] : ['overleaf-read'],
      }),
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
    read_file: readProjectFile,
    createPng: async (a: OperationInput<'create_file'>, bytes: Uint8Array) => {
      assertWrite(a.projectId, a.writeMode)
      const path = gitImagePath(a.filePath)
      if (entries.has(path)) throw new McpError('REVISION_CONFLICT', 'The path already exists.')
      return await storeBlob(path, bytes)
    },
    create_file: async (a: OperationInput<'create_file'>) => {
      assertWrite(a.projectId, a.writeMode)
      const path = gitTextPath(a.filePath)
      if (entries.has(path)) throw new McpError('REVISION_CONFLICT', 'The path already exists.')
      return await storeText(path, a.content ?? '')
    },
    write_file: async (a: OperationInput<'write_file'>) => {
      assertWrite(a.projectId, a.writeMode)
      if (a.edits) {
        const current = await readFile(a.projectId, gitTextPath(a.filePath))
        if (current.revision !== a.revision) throw new McpError('REVISION_CONFLICT', 'The document changed.')
        const edits = a.edits.map(edit => ({ oldText: normalizeLf(edit.oldText), newText: normalizeLf(edit.newText) }))
        return await writeFile(a.projectId, a.filePath, a.revision, applyTextEdits(current.content, edits), a.writeMode)
      }
      if (a.content === undefined) throw new McpError('INVALID_ARGUMENT', 'Document contents or edits are required.')
      return await writeFile(a.projectId, a.filePath, a.revision, a.content, a.writeMode)
    },
    write_section: async (a: OperationInput<'write_section'>) => {
      assertWrite(a.projectId, a.writeMode)
      return await sections.writeSection(a.projectId, a.filePath, a.revision, a.sectionId, a.content, a.writeMode, {
        followIncludes: a.followIncludes,
      })
    },
    get_full_document: (a: OperationInput<'get_full_document'>) =>
      sections.getFullDocument(a.projectId, a.rootFilePath ?? defaultTex, a.maxDepth),
    get_sections: (a: OperationInput<'get_sections'>) =>
      sections.getSections(a.projectId, a.filePath, { followIncludes: a.followIncludes }),
    get_section_content: (a: OperationInput<'get_section_content'>) =>
      sections.getSectionContent(a.projectId, a.filePath, a.sectionId, { followIncludes: a.followIncludes }),
  }
}

type Snapshot = Awaited<ReturnType<typeof openSnapshot>>

export async function withGitSnapshot<T>(
  project: GitProject,
  use: (snapshot: Snapshot) => Promise<T>,
  onWriteVerified?: () => void
): Promise<T> {
  try {
    return await inTemporaryRepo(async dir => await use(await openSnapshot(project, dir, onWriteVerified)))
  } catch (error) {
    if (error instanceof McpError || (error instanceof Error && error.message === 'NO_READABLE_DOCUMENT')) throw error
    throw new McpError('REMOTE_ERROR', 'The Overleaf Git operation failed.')
  }
}

export async function listGitProject(
  project: GitProject,
  input: OperationInput<'list_projects'>,
  writeVerified = false
) {
  const url = repositoryUrl(project)
  await git.getRemoteInfo({ url, http: gitTransport(project, url) })
  const listing = {
    projects: [
      { id: project.projectId, name: project.projectId, accessLevel: writeVerified ? 'readAndWrite' : 'unknown' },
    ],
  }
  const account = new AccountApi({ postJson: () => Promise.resolve(listing) })
  return account.listProjects(input)
}
