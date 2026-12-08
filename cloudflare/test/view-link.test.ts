import { afterEach, describe, expect, it, vi } from 'vitest'

import { openViewLink } from '../src/view-link.js'

afterEach(() => vi.unstubAllGlobals())

describe('viewer link validation', () => {
  it.each([
    'https://other.example/read/abcdefghijkl',
    'https://user@www.overleaf.com/read/abcdefghijkl',
    'http://www.overleaf.com/read/abcdefghijkl',
    'https://www.overleaf.com/project/' + 'a'.repeat(24),
    'https://www.overleaf.com/project/' + 'a'.repeat(24) + '/share',
    'https://www.overleaf.com/1234567890abcdef',
  ])('rejects %s before any request', async input => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await expect(openViewLink(input)).rejects.toThrow('VIEW_LINK_INVALID')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([
    { grantAnonymousAccess: 'readOnly', redirect: 'https://elsewhere.invalid/project/' + 'a'.repeat(24) },
    { grantAnonymousAccess: 'readAndWrite', redirect: '/project/' + 'a'.repeat(24) },
    { redirect: '/login' },
  ])('refuses an unexpected grant without following redirects or returning the link', async grant => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response('<meta name="ol-csrfToken" content="fixture">'))
      .mockResolvedValueOnce(Response.json(grant))
    vi.stubGlobal('fetch', fetcher)
    await expect(openViewLink('https://www.overleaf.com/read/abcdefghijkl')).rejects.toThrow(/^VIEW_LINK_UNAVAILABLE$/u)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})
