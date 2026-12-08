import { CookieJar } from 'tough-cookie'

import { parseBootstrapMeta, requireCsrfToken } from '../../src/http/bootstrap.js'
import { OverleafHttpClient } from '../../src/http/client.js'
import { OVERLEAF_ORIGIN } from './cookies.js'
import { overleafFetcher } from './transport.js'

/** Join as a new anonymous viewer. The supplied link is never saved or returned. */
export async function openViewLink(input: unknown): Promise<{ jar: CookieJar; projectId: string }> {
  const invalid = () => new Error('VIEW_LINK_INVALID')
  if (typeof input !== 'string' || input.length > 512 || !URL.canParse(input)) throw invalid()
  const url = new URL(input)
  if (url.origin !== OVERLEAF_ORIGIN || url.username || url.password || url.search) throw invalid()
  const project = /^\/project\/([a-f0-9]{24})\/share$/u.exec(url.pathname)
  const legacy = /^\/read\/[a-z]{12}$/u.test(url.pathname)
  if (!project && !legacy) throw invalid()
  if (project && !url.hash) throw invalid()
  if (url.hash && !/^#[a-zA-Z0-9_-]{1,256}$/u.test(url.hash)) throw invalid()

  const jar = new CookieJar()
  let csrf: string | undefined
  const http = new OverleafHttpClient({
    baseUrl: OVERLEAF_ORIGIN,
    jar,
    csrfToken: () => csrf,
    defaultTimeoutMs: 10000,
    readAttempts: 1,
    fetcher: overleafFetcher(jar),
  })
  try {
    const page = await http.request('GET', url.pathname)
    csrf = requireCsrfToken(parseBootstrapMeta(await page.text()))
    if (project) {
      const result = await http.postJson<{ valid?: boolean; redirect?: boolean }>(url.pathname + '/validate', {
        token: url.hash.slice(1),
      })
      if (result.valid === true && result.redirect === true) return { jar, projectId: project[1]! }
    } else {
      const result = await http.postJson<{ grantAnonymousAccess?: string; redirect?: string }>(
        url.pathname + '/grant',
        {
          confirmedByUser: false,
          tokenHashPrefix: url.hash,
        }
      )
      const target = typeof result.redirect === 'string' && /^\/project\/([a-f0-9]{24})$/u.exec(result.redirect)
      if (result.grantAnonymousAccess === 'readOnly' && target) return { jar, projectId: target[1]! }
    }
  } catch {
    // An upstream diagnostic can contain the sharing token in the request path.
  }
  throw new Error('VIEW_LINK_UNAVAILABLE')
}
