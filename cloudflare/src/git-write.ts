import { createHash } from 'node:crypto'
import * as git from 'isomorphic-git'

import { McpError } from '../../src/core/errors.js'
import { isTextFileName } from '../../src/overleaf/sync.js'
import { normalizeProjectPath } from '../../src/overleaf/tree.js'

export interface GitRepo {
  fs: git.FsClient
  dir: string
  cache: object
}

export function gitRevision(projectId: string, path: string, oid: string): string {
  const file = createHash('sha256').update(projectId).update('\0').update(path).digest('hex')
  return 'git:' + oid + ':' + file
}

export function validateGitRevision(token: string): void {
  // A blob-only token issued by a previous read-only deployment needs a fresh read.
  if (!/^git:[0-9a-f]{40}(?::[0-9a-f]{64})?$/u.test(token))
    throw new McpError('INVALID_ARGUMENT', 'A Git revision from this document is required.')
}

export function gitTextPath(input: string): string {
  const path = normalizeProjectPath(input)
  if (
    input.split(/[\\/]/u).some(part => part === '..' || part.toLowerCase() === '.git') ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    /[\p{Cc}]/u.test(path) ||
    !isTextFileName(path)
  )
    throw new McpError('INVALID_ARGUMENT', 'A project-relative text document path is required.')
  return path
}

/** Rebuild only the ancestor trees. Unrelated blobs, modes and unsupported tree entries are preserved verbatim. */
export async function changeGitTree(repo: GitRepo, root: string, path: string, blob: string, original?: string) {
  const parts = path.split('/')
  const parents: { tree: git.TreeObject; name: string }[] = []
  let oid = root
  for (const name of parts) {
    const { tree } = await git.readTree({ ...repo, oid })
    const entry = tree.find(item => item.path === name)
    parents.push({ tree, name })
    if (parents.length === parts.length) {
      if (entry && original === undefined) throw new McpError('REVISION_CONFLICT', 'The path already exists.')
      if (
        original !== undefined &&
        (entry?.oid !== original || entry.type !== 'blob' || !/^100(644|755)$/u.test(entry.mode))
      )
        throw new McpError('REVISION_CONFLICT', 'The document changed; read it again.')
    } else {
      if (entry?.type !== 'tree') throw new McpError('NOT_FOUND', 'The parent folder does not exist.')
      oid = entry.oid
    }
  }
  let child = blob
  for (const { tree, name } of parents.reverse()) {
    const entry = tree.find(item => item.path === name)
    if (entry) entry.oid = child
    else tree.push({ path: name, type: 'blob', mode: '100644', oid: child })
    child = await git.writeTree({ ...repo, tree })
  }
  return child
}

export async function pushGitDocument(options: {
  repo: GitRepo
  url: string
  head: string
  tree: string
  transport(onSend: () => void): git.HttpClient
  verify(branch: string, commit: string): Promise<boolean>
}) {
  const { repo, url, head, tree } = options
  const branch = await git.currentBranch({ ...repo, fullname: true })
  if (!branch || !branch.startsWith('refs/heads/')) throw new McpError('PROTOCOL_UNSUPPORTED', 'No default Git branch.')
  const commit = await git.commit({
    ...repo,
    tree,
    parent: [head],
    ref: branch,
    author: { name: 'Overleaf MCP', email: 'overleaf-mcp@example.invalid' },
    message: 'Edit project document through Overleaf MCP',
  })
  let sent = false
  let acknowledged = false
  try {
    await git.push({
      ...repo,
      url,
      remote: 'origin',
      ref: branch,
      remoteRef: branch,
      http: options.transport(() => {
        sent = true
      }),
      onPrePush({ remoteRef }) {
        if (remoteRef.ref !== branch || remoteRef.oid !== head)
          throw new McpError('REVISION_CONFLICT', 'The project changed before the push. Read it again.')
        return true
      },
    })
    acknowledged = true
  } catch (error) {
    if (
      !sent ||
      (error instanceof McpError && ['AUTH_EXPIRED', 'PERMISSION_DENIED', 'RATE_LIMITED'].includes(error.code))
    )
      throw error
    if (error instanceof git.Errors.GitPushError) {
      const reason = error.data.result.refs[branch]?.error ?? ''
      if (/non-fast-forward|stale|cannot lock|failed to update ref|expected .* but/i.test(reason))
        throw new McpError('REVISION_CONFLICT', 'The remote branch changed during the push.')
      throw new McpError('REMOTE_ERROR', 'Overleaf rejected the Git commit.')
    }
    // The server may have applied the push before the response was lost. Observe once, never resend.
  }
  let visible: boolean
  try {
    visible = await options.verify(branch, commit)
  } catch {
    throw new McpError('OUTCOME_UNKNOWN', 'The push could not be verified. Read the document before any further write.')
  }
  if (!visible)
    throw new McpError(
      acknowledged ? 'REVISION_CONFLICT' : 'OUTCOME_UNKNOWN',
      'The requested content was not observed after the push.'
    )
  return acknowledged ? {} : { recoveredAfterTimeout: true as const }
}
