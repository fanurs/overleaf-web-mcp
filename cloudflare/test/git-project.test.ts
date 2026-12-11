import { afterEach, describe, expect, it, vi } from 'vitest'

import { parseGitProject, withGitSnapshot } from '../src/git-project.js'
import { gitFixture } from './git-fixture.js'

afterEach(() => vi.unstubAllGlobals())
describe('Overleaf Git reads', () => {
  const id = 'c'.repeat(24)
  it('accepts the Overleaf clone command and refuses other origins, paths or embedded credentials', () => {
    expect(parseGitProject({ url: 'git clone https://git@git.overleaf.com/' + id, token: ' example ' })).toEqual({
      access: 'git',
      projectId: id,
      token: 'example',
    })
    for (const url of [
      'https://git.overleaf.com.evil.example/' + id,
      'https://git:password@git.overleaf.com/' + id,
      'https://git.overleaf.com/' + id + '/extra',
      'https://git.overleaf.com/' + id + '?other=1',
    ])
      expect(() => parseGitProject({ url, token: 'example' })).toThrow('GIT_URL_INVALID')
    expect(() => parseGitProject({ url: 'https://git.overleaf.com/' + id, token: '' })).toThrow('GIT_TOKEN_REQUIRED')
  })

  it('reads a real Git pack, follows TeX includes in one snapshot, and sees subsequent commits', async () => {
    const fixture = gitFixture()
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => fixture.fetch(new Request(url, init)))
    const project = parseGitProject(fixture)
    try {
      await withGitSnapshot(project, async snapshot => {
        const tree = await snapshot.get_project_tree()
        expect(tree.entities.map(e => e.path)).toContain('figure.png')
        const args = { projectId: id, filePath: 'chapters/body.tex' }
        expect((await snapshot.read_file(args)).content).toContain('Initial fixture')
        expect((await snapshot.get_full_document({ projectId: id })).text).toContain('Initial fixture')
        const items = await snapshot.get_sections({ ...args, followIncludes: false })
        const section = await snapshot.get_section_content({
          ...args,
          sectionId: items.sections[0]!.id,
          followIncludes: false,
        })
        expect(section.content).toContain('Initial fixture')
        expect(await snapshot.read_file({ ...args, filePath: 'figure.png' })).toMatchObject({
          encoding: 'base64',
          content: 'AMD/',
          totalBytes: 3,
        })
        expect(await snapshot.read_file({ ...args, filePath: 'figure.png' }, 2)).toMatchObject({
          byteOffset: 2,
          content: '/w==',
        })
        await expect(snapshot.read_file({ ...args, filePath: 'figure.png' }, 4)).rejects.toMatchObject({
          code: 'INVALID_ARGUMENT',
        })
      })
      expect(fixture.calls).toEqual(['GET', 'POST'])
      fixture.update()
      expect(await withGitSnapshot(project, async s => (await s.get_full_document({ projectId: id })).text)).toContain(
        'Updated fixture'
      )
      await expect(withGitSnapshot({ ...project, token: 'invalid' }, s => s.probe())).rejects.toMatchObject({
        code: 'AUTH_EXPIRED',
      })
    } finally {
      fixture.close()
    }
  })
})

describe('Overleaf Git edits', () => {
  const id = 'c'.repeat(24)
  const base = { projectId: id, filePath: 'chapters/new.tex', writeMode: 'untracked' as const }

  it('creates, updates and edits sections using verified commits while preserving the rest of the project', async () => {
    const fixture = gitFixture()
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => fixture.fetch(new Request(url, init)))
    const project = parseGitProject(fixture)
    const verified = vi.fn()
    try {
      const created = await withGitSnapshot(
        project,
        s => s.create_file({ ...base, content: '\\section{Test}\nOld.\n' }),
        verified
      )
      expect(created).toMatchObject({ protocol: 'git', writeMode: 'untracked', trackChangesActive: null })
      const target = await withGitSnapshot(project, s => s.get_sections({ ...base, followIncludes: false }))
      const edited = await withGitSnapshot(
        project,
        s =>
          s.write_section({
            ...base,
            revision: created.revision,
            sectionId: target.sections[0]!.id,
            content: 'New.\n',
            followIncludes: false,
          }),
        verified
      )
      expect(edited.revision).not.toBe(created.revision)
      const current = await withGitSnapshot(project, s => s.read_file(base))
      expect(current.content).toBe('\\section{Test}\nNew.\n')
      expect(current.revision).toBe(edited.revision)
      expect(verified).toHaveBeenCalledTimes(2)
      await expect(
        withGitSnapshot(project, s => s.write_file({ ...base, revision: created.revision, content: 'stale' }), verified)
      ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      await expect(
        withGitSnapshot(project, s => s.create_file({ ...base, content: 'overwrite' }), verified)
      ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      await expect(
        withGitSnapshot(project, s => s.create_file({ ...base, filePath: '.Git/config.tex' }), verified)
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(
        withGitSnapshot(project, s => s.create_file({ ...base, filePath: 'missing/sub.tex' }), verified)
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(
        withGitSnapshot(project, s => s.create_file({ ...base, filePath: 'other.tex', writeMode: 'tracked' }), verified)
      ).rejects.toMatchObject({ code: 'REVIEW_UNSUPPORTED' })
      expect((await withGitSnapshot(project, s => s.read_file({ ...base, filePath: 'main.tex' }))).content).toBe(
        '\\input{chapters/body}\n'
      )
    } finally {
      fixture.close()
    }
  })

  it('refuses concurrent branch advances and checks an unacknowledged write without sending it twice', async () => {
    const fixture = gitFixture()
    const project = parseGitProject(fixture)
    let advance = true
    let loseReply = false
    let pushes = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (advance && url.endsWith('service=git-receive-pack')) {
        advance = false
        fixture.update()
      }
      const response = await fixture.fetch(new Request(url, init))
      if (url.endsWith('/git-receive-pack')) {
        pushes++
        if (loseReply) throw new Error('lost response')
      }
      return response
    })
    try {
      const verified = vi.fn()
      await expect(
        withGitSnapshot(project, s => s.create_file({ ...base, content: 'first' }), verified)
      ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      expect(pushes).toBe(0)
      loseReply = true
      const result = await withGitSnapshot(project, s => s.create_file({ ...base, content: 'second' }), verified)
      expect(result).toMatchObject({ recoveredAfterTimeout: true })
      expect(pushes).toBe(1)
      expect(verified).toHaveBeenCalledOnce()
    } finally {
      fixture.close()
    }
  })

  it('honors read-only Git permissions without posting a pack or verifying an edit', async () => {
    const fixture = gitFixture()
    let posts = 0
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url.endsWith('service=git-receive-pack')) return new Response(null, { status: 403 })
      if (url.endsWith('/git-receive-pack')) posts++
      return fixture.fetch(new Request(url, init))
    })
    const verified = vi.fn()
    try {
      await expect(
        withGitSnapshot(parseGitProject(fixture), s => s.create_file({ ...base, content: 'no' }), verified)
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(posts).toBe(0)
      expect(verified).not.toHaveBeenCalled()
    } finally {
      fixture.close()
    }
  })
})
