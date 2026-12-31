import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import process from 'node:process'

const sendEmail = vi.fn(async () => ({ sent: true }))
const kv = new Map()
vi.mock('../../../api/lib/email.js', () => ({ sendEmail: (...a) => sendEmail(...a) }))
vi.mock('../../../api/lib/kvCache.js', () => ({ cacheGet: async k => kv.get(k) ?? null, cacheSet: async (k, v) => { kv.set(k, v); return true } }))

let handler
beforeEach(async () => { vi.resetModules(); ({ default: handler } = await import('../../../api/cron/poi-build-retry.js')) })

const RUNS_URL = 'https://api.github.com/repos/crayolaconsumer/weekend-adventure-planner/actions/workflows/poi-build.yml/runs?per_page=10'
const DISPATCH_URL = 'https://api.github.com/repos/crayolaconsumer/weekend-adventure-planner/actions/workflows/poi-build.yml/dispatches'
const today = () => new Date().toISOString().slice(0, 10)
const run = (id, created, status, conclusion) => ({ id, created_at: `${today()}T${created}Z`, status, conclusion })

async function call(auth = 'Bearer s3cret') {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this }, json(b) { this.body = b; return this } }
  await handler({ method: 'GET', headers: { authorization: auth } }, res)
  return res
}

// fetch mock that answers the runs lookup and (optionally) the dispatch POST
function stubFetch({ runsBody, runsStatus = 200, runsThrows = null, dispatchStatus = 204, dispatchThrows = null } = {}) {
  const calls = []
  const mock = vi.fn(async (url, init) => {
    calls.push({ url, method: init?.method || 'GET' })
    if (url === DISPATCH_URL) {
      if (dispatchThrows) throw dispatchThrows
      return { status: dispatchStatus, text: async () => '' }
    }
    if (runsThrows) throw runsThrows
    if (runsStatus !== 200) return { status: runsStatus, text: async () => 'nope' }
    return { status: 200, json: async () => ({ workflow_runs: runsBody || [] }) }
  })
  vi.stubGlobal('fetch', mock)
  return { mock, calls }
}

const dispatches = calls => calls.filter(c => c.method === 'POST')

describe('cron poi-build-retry', () => {
  beforeEach(() => {
    process.env.CRON_SECRET = 's3cret'
    process.env.GITHUB_DISPATCH_TOKEN = 'tok'
    kv.clear(); sendEmail.mockClear()
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(fn => { fn(); return 0 }) // skip the retry pause
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); delete process.env.GITHUB_DISPATCH_TOKEN })

  it('refuses unauthenticated calls', async () => {
    const { mock } = stubFetch()
    expect((await call('Bearer nope')).statusCode).toBe(401)
    expect(mock).not.toHaveBeenCalled()
  })

  it('reports a missing token without throwing or calling GitHub', async () => {
    delete process.env.GITHUB_DISPATCH_TOKEN
    const { mock } = stubFetch()
    expect((await call()).statusCode).toBe(502)
    expect(mock).not.toHaveBeenCalled()
  })

  it.each([
    ['succeeded', [run(1, '02:15:06', 'completed', 'success')]],
    ['is still running', [run(1, '02:15:06', 'in_progress', null)]],
    ['has no run today', [run(1, '02:15:06', 'completed', 'failure')].map(r => ({ ...r, created_at: '2020-01-01T02:15:06Z' }))],
    ['was already retried today', [run(2, '04:20:00', 'completed', 'failure'), run(1, '02:15:06', 'completed', 'failure')]],
  ])('takes no action when the nightly %s', async (_label, runsBody) => {
    const { mock, calls } = stubFetch({ runsBody })
    const res = await call()
    expect(res.statusCode).toBe(200)
    expect(res.body.dispatched).toBe(false)
    expect(dispatches(calls)).toHaveLength(0)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it.each(['failure', 'cancelled'])('re-dispatches once when the nightly was %s', async conclusion => {
    const { mock, calls } = stubFetch({ runsBody: [run(1, '02:15:06', 'completed', conclusion)] })
    const res = await call()
    expect(res.statusCode).toBe(200)
    expect(res.body.dispatched).toBe(true)
    expect(res.body.reason).toContain(conclusion)
    const [post] = dispatches(calls)
    expect(post.url).toBe(DISPATCH_URL)
    expect(mock.mock.calls.find(c => c[0] === DISPATCH_URL)[1].body).toBe(JSON.stringify({ ref: 'main' }))
  })

  it('retries the lookup once after a 5xx and then gives up quietly (GitHub already emailed the failure)', async () => {
    const { mock, calls } = stubFetch({ runsStatus: 502 })
    expect((await call()).statusCode).toBe(502)
    expect(mock).toHaveBeenCalledTimes(2)
    expect(dispatches(calls)).toHaveLength(0)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('does not retry a 4xx lookup (a bad token will not fix itself)', async () => {
    const { mock } = stubFetch({ runsStatus: 401 })
    expect((await call()).statusCode).toBe(502)
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('a transient lookup failure that clears on retry still re-dispatches', async () => {
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push({ url, method: init?.method || 'GET' })
      if (url === DISPATCH_URL) return { status: 204, text: async () => '' }
      if (calls.filter(c => c.url === RUNS_URL).length === 1) throw new TypeError('fetch failed')
      return { status: 200, json: async () => ({ workflow_runs: [run(1, '02:15:06', 'completed', 'failure')] }) }
    }))
    const res = await call()
    expect(res.statusCode).toBe(200)
    expect(res.body.dispatched).toBe(true)
  })

  it('a failed re-dispatch emails the manual command once per 24 h, never the token', async () => {
    const { mock } = stubFetch({ runsBody: [run(1, '02:15:06', 'completed', 'failure')], dispatchStatus: 403 })
    expect((await call()).statusCode).toBe(502)
    expect((await call()).statusCode).toBe(502) // second run the same day: throttled
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const mail = sendEmail.mock.calls[0][0]
    expect(mail.text).toContain('gh workflow run poi-build.yml')
    expect(mail.text).toContain('403')
    expect(JSON.stringify(mail)).not.toContain('Bearer')
    expect(dispatches(mock.mock.calls.map(c => ({ url: c[0], method: c[1]?.method }))).length).toBe(2) // attempted twice, emailed once
  })

  it('a timed-out re-dispatch POST is not retried (it may have started the build) and emails', async () => {
    const { mock } = stubFetch({ runsBody: [run(1, '02:15:06', 'completed', 'failure')], dispatchThrows: new DOMException('aborted', 'TimeoutError') })
    expect((await call()).statusCode).toBe(502)
    expect(dispatches(mock.mock.calls.map(c => ({ url: c[0], method: c[1]?.method })))).toHaveLength(1)
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  it('gives the function room for a lookup, a retry and the dispatch', async () => {
    const { readFileSync } = await import('node:fs')
    const { functions } = JSON.parse(readFileSync('vercel.json', 'utf8'))
    expect(functions['api/cron/poi-build-retry.js'].maxDuration).toBeGreaterThanOrEqual(40)
  })
})
