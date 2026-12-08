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
        await expect(snapshot.read_file({ ...args, filePath: 'figure.png' })).rejects.toMatchObject({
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
