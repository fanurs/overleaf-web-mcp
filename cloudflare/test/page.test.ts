import { createContext, runInContext } from 'node:vm'

import { describe, expect, it, vi } from 'vitest'

import { SETUP_HTML, SETUP_JS } from '../src/page.js'

class Element {
  textContent = ''
  value = ''
  hidden = false
  disabled = false
  href = ''
  children: Element[] = []
  onclick?: () => Promise<void>
  append(element: Element) {
    this.children.push(element)
  }
  replaceChildren() {
    this.children = []
  }
  removeAttribute(name: string) {
    if (name === 'href') this.href = ''
  }
}
function page(initial: object, probeResult?: object, hash = '') {
  const nodes = new Map<string, Element>()
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new Element())
    return nodes.get(id)!
  }
  const status = initial
  const timers: Array<() => Promise<void>> = []
  const clocks: Array<() => void> = []
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/git-link') {
      expect(JSON.parse(init?.body as string)).toEqual({
        url: 'https://git.overleaf.com/' + 'a'.repeat(24),
        token: 'test-token',
      })
      Object.assign(status, { access: 'git', linked: true })
      return Response.json({ linked: true, verified: true })
    }
    if (path === '/api/view-link') {
      expect(init?.method).toBe('POST')
      expect(JSON.parse(init?.body as string)).toEqual({ url: 'https://www.overleaf.com/read/abcdefghijkl' })
      Object.assign(status, { access: 'view-link', linked: true })
      return Response.json({ linked: true, verified: true })
    }
    if (path === '/api/status') return Response.json(status)
    if (path === '/api/probe') return Response.json(probeResult)
    throw new Error('Unexpected request: ' + path)
  })
  const context = createContext({
    document: { querySelector: node, querySelectorAll: () => [], createElement: () => new Element() },
    window: { location: { hash }, open: vi.fn(), addEventListener: vi.fn() },
    URL,
    Date,
    fetch,
    setTimeout: (fn: () => Promise<void>) => {
      timers.push(fn)
      return timers.length
    },
    clearTimeout: () => {},
    setInterval: (fn: () => void) => {
      clocks.push(fn)
      return clocks.length
    },
    clearInterval: () => {},
  })
  runInContext(SETUP_JS, context)
  return {
    node,
    fetch,
    timers,
    clocks,
  }
}

describe('connection setup page', () => {
  it('prefills the selected Git project, clears the token after connecting, and describes Git edits', async () => {
    const test = page({ linked: false }, undefined, '#git-project=' + 'a'.repeat(24))
    await vi.waitFor(() => expect(test.node('#result').textContent).toContain('Git URL'))
    expect(test.node('#git-url').value).toBe('https://git.overleaf.com/' + 'a'.repeat(24))
    test.node('#git-token').value = 'test-token'
    await test.node('#connect-git').onclick!()
    expect(test.node('#git-token').value).toBe('')
    expect(test.node('#result').textContent).toContain('ChatGPT can read and edit text files')
    expect(test.node('#edit-test').hidden).toBe(true)
  })
  it('connects a viewer in one action, clears the private link and hides the edit test', async () => {
    const test = page({ linked: false })
    await vi.waitFor(() => expect(test.node('#result').textContent).toContain('Enter your Overleaf Git URL'))
    test.node('#view-link').value = 'https://www.overleaf.com/read/abcdefghijkl'
    await test.node('#connect-view').onclick!()
    expect(test.node('#view-link').value).toBe('')
    expect(test.node('#result').textContent).toContain('ChatGPT can read this project')
    expect(test.node('#edit-test').hidden).toBe(true)
  })

  it('ignores legacy pending login state without polling, timers or launch controls', async () => {
    const test = page({
      linked: true,
      usage: [],
      login: { elapsedMs: 10000, expiresAt: Date.now() + 100000, watching: true },
    })
    await vi.waitFor(() => expect(test.node('#result').textContent).toContain('Overleaf session saved'))
    expect(test.fetch.mock.calls.map(call => call[0])).toEqual(['/api/status', '/api/status'])
    expect(test.clocks).toHaveLength(0)
    expect(test.timers).toHaveLength(0)
    expect(SETUP_HTML).toContain('can no longer launch cloud browsers')
    expect(SETUP_HTML).toContain('Download complete time log')
    expect(SETUP_HTML).not.toContain('id="start"')
    expect(SETUP_HTML).not.toContain('id="finish"')
    expect(SETUP_HTML).not.toContain('/connect/login')
  })

  it('shows a saved helper session instead of an old expired cloud attempt', async () => {
    const test = page({
      linked: true,
      usage: [{ startedAt: Date.now(), elapsedMs: 240000, timing: 'estimated', outcome: 'expired' }],
    })
    await vi.waitFor(() => expect(test.node('#result').textContent).toContain('Overleaf session saved'))
    expect(test.node('#usage-summary').textContent).toContain('240.0 s estimated')
  })

  it('explains a successful read that used an existing document without changing project settings', async () => {
    const test = page(
      { linked: true, usage: [] },
      {
        authenticated: true,
        projectJoined: true,
        documentRead: true,
        characters: 19,
        protocol: 'sharejs',
        documentSelection: 'project_document',
      }
    )
    await vi.waitFor(() => expect(test.node('#result').textContent).toContain('Overleaf session saved'))
    await test.node('#probe').onclick!()
    expect(test.node('#result').textContent).toContain('Connection verified')
    expect(test.node('#result').textContent).toContain('read another existing text document')
    expect(test.fetch.mock.calls.map(call => call[0]).filter(path => path !== '/api/status')).toEqual(['/api/probe'])
    expect(test.clocks).toHaveLength(0)
  })

  it('labels missing launch measurements as unknown, not zero browser time', async () => {
    const test = page({
      linked: false,
      usage: [{ startedAt: Date.now(), elapsedMs: 600, timing: 'unavailable', outcome: 'launch_failed' }],
    })
    await vi.waitFor(() => expect(test.node('#usage-summary').textContent).toContain('unknown'))
    expect(test.node('#usage-summary').textContent).toContain('0.6 s elapsed')
    expect(test.node('#usage').children[0]!.children[1]!.textContent).toBe('Unknown (0.6 s elapsed)')
  })
})
