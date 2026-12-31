/**
 * Cron: re-dispatch the nightly POI build when today's run failed.
 *
 * The 02:15 build fails roughly one night in four because Geofabrik refuses
 * TCP connections from the runner's egress IP: they block IP ranges for abuse
 * (blog.geofabrik.de, 2025-09-10, "Download responsibly!"), and GitHub-hosted
 * runners land on shared cloud ranges that are sometimes blocked, at random.
 * Retrying from the SAME runner can never help (same blocked IP), but a
 * re-dispatch gets a fresh runner and nearly always succeeds.
 *
 * This cron runs at 04:15 UTC (the nightly is finished by then), looks at
 * today's poi-build runs, and re-dispatches at most once per day when the
 * newest run failed or was cancelled. Success / still running / already
 * retried / no run today -> no action.
 *
 * A failed nightly already emails the operator via GitHub's own run-failure
 * notifications, so only a failed RETRY dispatch emails here (throttled 24 h).
 *
 * Auth: the Bearer CRON_SECRET Vercel attaches to scheduled runs (lib/cronAuth.js).
 */

export const config = { runtime: 'nodejs' }

import { isAuthorizedCron } from '../lib/cronAuth.js'
import { sendEmail } from '../lib/email.js'
import { cacheGet, cacheSet } from '../lib/kvCache.js'

const REPO = 'crayolaconsumer/weekend-adventure-planner'
const WORKFLOW = 'poi-build.yml'
const ALERT_EMAIL = process.env.MODERATION_ALERT_EMAIL || 'fittonj@gmail.com'
const ALERT_THROTTLE_SECONDS = 24 * 60 * 60
const lastAlertAt = {}
const RETRY_DELAY_MS = 2000
const MANUAL_CMD = 'gh workflow run poi-build.yml -R crayolaconsumer/weekend-adventure-planner'

export default async function handler(req, res) {
  if (!isAuthorizedCron(req)) return res.status(401).json({ error: 'Unauthorized' })

  const token = process.env.GITHUB_DISPATCH_TOKEN
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ROAM-cron (+https://www.go-roam.uk)',
  }

  // Run lookup: idempotent, so one retry on a timeout/5xx/network error. A
  // missed lookup would silently skip the only retry of the day. A 4xx (bad
  // token/repo) is not retried: it will not fix itself.
  let runs = null
  let lookupError = token ? null : 'GITHUB_DISPATCH_TOKEN not set'
  if (token) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, RETRY_DELAY_MS))
      try {
        const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=10`, {
          headers, signal: AbortSignal.timeout(10_000),
        })
        if (r.status === 200) {
          runs = (await r.json()).workflow_runs || []
          lookupError = null
          break
        }
        lookupError = `GitHub answered ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`
        if (r.status < 500) break
      } catch (err) {
        lookupError = err.message
      }
    }
  }

  if (lookupError) {
    // No email: GitHub's own failure notification already reached the operator,
    // and this function could not establish that anything failed.
    console.error(`[poi-build-retry] run lookup failed: ${lookupError}`)
    return res.status(502).json({ error: 'run lookup failed' })
  }

  const today = new Date().toISOString().slice(0, 10)
  const todays = runs
    .filter(r => String(r.created_at || '').startsWith(today))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))

  const latest = todays[0]
  let reason
  if (!latest) {
    reason = 'no poi-build runs today' // dispatch chain problem: gh-dispatch's own alerting covers it
  } else if (latest.status !== 'completed') {
    reason = `run ${latest.id} still ${latest.status}`
  } else if (latest.conclusion === 'success') {
    reason = `run ${latest.id} succeeded`
  } else if (todays.length >= 2) {
    reason = `run ${latest.id} ${latest.conclusion}, already retried today (${todays.length} runs)`
  } else {
    reason = `run ${latest.id} ${latest.conclusion}; re-dispatching for a fresh runner IP`
    // Re-dispatch. Single attempt: a POST that times out may still have been
    // accepted, and a duplicate poi-build is a second ~45 min build + load.
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
        method: 'POST', headers, body: JSON.stringify({ ref: 'main' }), signal: AbortSignal.timeout(10_000),
      })
      if (r.status !== 204) {
        throw new Error(`GitHub answered ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`)
      }
    } catch (err) {
      console.error(`[poi-build-retry] ${reason} -> dispatch failed: ${err.message}`)
      const throttleKey = 'alert:poi-build-retry'
      // KV down (cacheGet null) must not mean an email every day: this instance remembers too
      if (!(await cacheGet(throttleKey)) && Date.now() - (lastAlertAt.dispatch || 0) > ALERT_THROTTLE_SECONDS * 1000) {
        lastAlertAt.dispatch = Date.now()
        await cacheSet(throttleKey, 1, ALERT_THROTTLE_SECONDS)
        await sendEmail({
          to: ALERT_EMAIL,
          subject: 'ROAM: nightly POI build failed and the auto re-dispatch could not start',
          text: `Today's poi-build run needs a manual re-dispatch.\n\n${reason}\n\nDispatch error: ${err.message}\n\nRe-dispatch with:\n  ${MANUAL_CMD}`,
        })
      }
      return res.status(502).json({ reason, dispatched: false })
    }
  }

  console.log(`[poi-build-retry] ${reason}`)
  return res.status(200).json({ reason, dispatched: reason.includes('re-dispatching') })
}
