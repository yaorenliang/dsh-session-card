/**
 * The Host half of dsh-session-card.
 *
 * Its one job: answer "what did the person last ask in each session" — the line
 * the sidebar card shows under the official title. That text is not in the
 * session list the browser receives (the turnOutline projection is deliberately
 * excluded from summary keys), so the Host reads it through the projection
 * registry and serves it over an authenticated route.
 *
 * @module @deepseek-ai/dsh-session-card/host
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-turn-outline'
import { latestPrompt } from '../core/prompt.ts'

export const name = 'dsh-session-card'
export const inject = ['connection', 'sessionPersistence', 'sessionProjections', 'sessions', 'jobs']

/** Route the browser half reads. */
const ROWS_PATH = '/api/dsh-session-card/rows'

/** The projection unit carrying each turn's opening human prompt. */
const OUTLINE_KEY = 'turnOutline'

/** Most sessions one request may ask about; a sidebar never shows more. */
const MAX_IDS = 500

/** How long a stored-header listing serves before it is re-read. */
const HEADER_TTL_MS = 5000

/** What one row contributes beyond what the browser already knows. */
export interface RowFacts {
  /** Newest human question, reduced to one line; absent when there is none. */
  readonly prompt?: string
  /** Jobs owned by this session that are running right now. */
  readonly jobs: number
}

/** The route's body. */
export interface RowsPayload {
  readonly ok: true
  /** Rows keyed by session id; a session with nothing to add is omitted. */
  readonly rows: Record<string, RowFacts>
  /** Reading time, so a client can bound its own staleness. */
  readonly at: number
}

/** A stored-header listing, cached briefly so polling costs no disk I/O. */
interface HeaderCache {
  readonly at: number
  readonly headers: readonly SessionHeader[]
}

let headerCache: HeaderCache | undefined
let headerPending: Promise<readonly SessionHeader[]> | undefined

/**
 * List stored session headers, reusing a recent read.
 *
 * The browser polls while a turn runs, and every row needs a header to address
 * the projection cache by lifecycle identity. A short TTL turns a burst of
 * polls into one directory scan while still noticing a session created seconds
 * ago — a request naming an id the cached listing lacks re-reads at once.
 * @param persistence - the persistence service.
 * @param ids - requested ids, used to widen the TTL when one is missing.
 * @returns every stored header.
 */
async function readHeaders(
  persistence: Context['sessionPersistence'],
  ids: readonly string[] | undefined,
): Promise<readonly SessionHeader[]> {
  const cached = headerCache
  if (cached !== undefined && Date.now() - cached.at < HEADER_TTL_MS) {
    const covered = ids === undefined || ids.every(id => cached.headers.some(header => header.id === id))
    if (covered) return cached.headers
  }
  if (headerPending === undefined) {
    headerPending = persistence.list().then((snapshots) => {
      const headers = snapshots.map(snapshot => snapshot.header)
      headerCache = { at: Date.now(), headers }
      return headers
    }).finally(() => { headerPending = undefined })
  }
  return headerPending
}

/**
 * Read one session's newest human question.
 *
 * An open session folds the live projection over its in-memory log, so a
 * question typed seconds ago is already visible; a stored session reads the
 * same projection's persisted state without opening the log, which is as stale
 * as its last checkpoint but never wrong.
 * @param header - the stored header addressing the cache record.
 * @param projections - the projection registry.
 * @param sessions - the live session store.
 * @returns the one-line question, or the empty string.
 */
function promptOf(
  header: SessionHeader,
  projections: Context['sessionProjections'],
  sessions: Context['sessions'],
): string {
  const live = sessions.get(header.id)
  const snapshot = live !== undefined
    ? projections.getProjections(live, [OUTLINE_KEY])
    : projections.getProjectionsFromCache(header, [OUTLINE_KEY])
  return latestPrompt(snapshot?.values[OUTLINE_KEY])
}

/**
 * Count the jobs this session owns that are running now.
 *
 * list() also reports unowned jobs and settled history, so ownership and
 * status are both required: a row must not claim work that belongs to nobody or
 * that finished an hour ago.
 * @param jobs - the job registry.
 * @param sessionId - the row's session.
 * @returns the running count.
 */
function countRunningJobs(jobs: Context['jobs'], sessionId: SessionId): number {
  let running = 0
  for (const job of jobs.list(sessionId)) {
    if (job.owner === sessionId && job.status === 'running') running += 1
  }
  return running
}

/**
 * Serve the row facts for the requested sessions.
 * @param ctx - the Host context.
 * @param ids - session ids to describe, or undefined for every stored session.
 * @returns one body for the browser half.
 */
async function readRows(ctx: Context, ids: readonly string[] | undefined): Promise<RowsPayload> {
  const wanted = ids === undefined ? undefined : new Set(ids)
  const rows: Record<string, RowFacts> = {}
  const headers = await readHeaders(ctx.sessionPersistence, ids)
  for (const header of headers) {
    if (wanted !== undefined && !wanted.has(header.id)) continue
    const prompt = promptOf(header, ctx.sessionProjections, ctx.sessions)
    const jobsRunning = countRunningJobs(ctx.jobs, header.id)
    if (prompt === '' && jobsRunning === 0) continue
    rows[header.id] = prompt === '' ? { jobs: jobsRunning } : { prompt, jobs: jobsRunning }
  }
  return { ok: true, rows, at: Date.now() }
}

/** Read the ids query parameter, or undefined when absent. */
function requestedIds(url: URL): readonly string[] | undefined {
  const raw = url.searchParams.get('ids')
  if (raw === null || raw === '') return undefined
  const ids = raw.split(',').map(id => id.trim()).filter(id => id !== '')
  if (ids.length === 0) return undefined
  return ids.slice(0, MAX_IDS)
}

/** Answer the rows route. */
async function respond(ctx: Context, request: Request): Promise<Response> {
  const body = await readRows(ctx, requestedIds(new URL(request.url)))
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Mount the rows route.
 * @param ctx - the Host context.
 */
export function apply(ctx: Context): void {
  const unregister = ctx.connection.fetch.register({
    path: ROWS_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: request => respond(ctx, request),
  })
  ctx.effect(() => () => {
    headerCache = undefined
    void unregister()
  }, 'dsh-session-card.routes')
}