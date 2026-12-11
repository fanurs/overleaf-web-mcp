// A disposable HTTP Git remote backed by the system Git executable. No network or account.
import process from 'node:process'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function gitFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'overleaf-fixture-'))
  const projectId = 'c'.repeat(24)
  const url = 'https://git.overleaf.com/' + projectId
  const token = 'offline-test-token'
  const command = (args: string[], input?: Uint8Array) =>
    execFileSync('git', args, {
      cwd: dir,
      input,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    })
  command(['init', '-q', '-b', 'main'])
  mkdirSync(join(dir, 'chapters'))
  writeFileSync(join(dir, 'main.tex'), '\\input{chapters/body}\n')
  writeFileSync(join(dir, 'chapters/body.tex'), '\\section{Findings}\nInitial fixture.\n')
  writeFileSync(join(dir, 'figure.png'), Uint8Array.of(0, 192, 255))
  function commit() {
    command(['add', '.'])
    command(['-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'fixture'])
  }
  commit()
  const calls: string[] = []
  return {
    projectId,
    url,
    token,
    calls,
    update() {
      writeFileSync(join(dir, 'chapters/body.tex'), '\\section{Findings}\nUpdated fixture.\n')
      commit()
    },
    async fetch(request: Request) {
      calls.push(request.method)
      if (request.headers.get('authorization') !== 'Basic ' + btoa('git:' + token))
        return new Response(null, { status: 401 })
      const service = request.url.endsWith('git-receive-pack') ? 'git-receive-pack' : 'git-upload-pack'
      const cmd = ['-c', 'receive.denyCurrentBranch=updateInstead', service.slice(4), '--stateless-rpc']
      if (request.method === 'GET') {
        assert.equal(request.url, url + '/info/refs?service=' + service)
        const line = '# service=' + service + '\n'
        const prefix = (line.length + 4).toString(16).padStart(4, '0') + line + '0000'
        const refs = command([...cmd, '--advertise-refs', dir])
        return new Response(new Blob([prefix, Uint8Array.from(refs).buffer]), {
          headers: { 'Content-Type': 'application/x-' + service + '-advertisement' },
        })
      }
      assert.equal(request.url, url + '/' + service)
      assert.equal(request.method, 'POST')
      const pack = command([...cmd, dir], new Uint8Array(await request.arrayBuffer()))
      return new Response(Uint8Array.from(pack).buffer, {
        headers: { 'Content-Type': 'application/x-' + service + '-result' },
      })
    },
    close() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
