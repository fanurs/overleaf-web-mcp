import { describe, expect, it } from 'vitest'
import { decodeGitPng, gitImagePath, MAX_PNG_BYTES } from '../src/git-image.js'
const fixture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg=='
describe('bounded Git image creation', () => {
  it('accepts a real new PNG path and preserves canonical image bytes', () => {
    expect(gitImagePath('figures/example.PNG')).toBe('figures/example.PNG')
    expect(btoa(Array.from(decodeGitPng(fixture), c => String.fromCharCode(c)).join(''))).toBe(fixture)
  })
  it('rejects non-PNG, noncanonical, corrupt, truncated, oversized and appended data', () => {
    const raw = atob(fixture)
    for (const x of [
      null,
      '',
      'AAE=',
      fixture + ' ',
      'https://example.invalid/image.png',
      btoa(raw.slice(0, -1)),
      btoa(raw + 'extra'),
      btoa(raw.substring(0, 29) + '0' + raw.substring(30)),
      'iVBORw0KGgoAAAANSUhEUgAAQAAAAAABCAAAAAAD9OmEAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
      'iVBORw0KGgoAAAANSUhEUgAAH0AAAB9ACAAAAAAjmvIoAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
    ])
      expect(() => decodeGitPng(x)).toThrow()
    expect(() => decodeGitPng('A'.repeat(4 * Math.ceil(MAX_PNG_BYTES / 3) + 4))).toThrow()
  })
  it('allows only relative non-hidden PNG paths and rejects ambiguous components', () => {
    for (const name of [
      '/file.png',
      '../file.png',
      'x/../file.png',
      'x//file.png',
      'x/./file.png',
      '.git/figure.png',
      'folder/.git/config.png',
      'C:/a.png',
      'picture.svg',
      'a.tex',
      'x.png/',
      'x\\y.png',
    ])
      expect(() => gitImagePath(name)).toThrow()
  })
})
