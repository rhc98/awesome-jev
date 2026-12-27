import { execSync } from 'node:child_process'

const API = 'https://api.github.com'

function token(): string {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  try {
    return execSync('gh auth token', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    throw new Error('No GITHUB_TOKEN and `gh auth token` failed')
  }
}
const TOKEN = token()

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Transient failures (5xx) and rate-limit windows get separate budgets: a long
// code-search reset window must not eat the retry budget meant for real errors.
const MAX_ATTEMPTS = 6
const MAX_RATE_WAITS = 10
const MAX_SLEEP_MS = 15 * 60_000

export type GhOpts = { accept?: string; raw?: boolean; allow404?: boolean }

/** Whether a 403 is a takedown rather than a rate limit. Reads a clone, so the body stays usable. */
async function isBlocked(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { message?: string; block?: unknown }
    return Boolean(body.block) || /access blocked/i.test(body.message ?? '')
  } catch {
    return false
  }
}

/** GET with rate-limit aware retry. Returns parsed JSON (or text when raw). */
export async function gh<T = any>(
  path: string,
  params: Record<string, string | number> = {},
  opts: GhOpts = {},
): Promise<T | null> {
  const url = new URL(path.startsWith('http') ? path : API + path)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v))
  let attempt = 0
  let rateWaits = 0
  let lastErr = ''
  // Network-level failures (socket closed, reset, DNS, a body cut off mid-read) throw
  // instead of returning a status. They are as transient as a 5xx and share its budget:
  // one dropped connection must not abort a whole curate run.
  const networkRetry = async (e: unknown) => {
    const err = e as Error & { cause?: { code?: string; message?: string } }
    lastErr = [err.message, err.cause?.code ?? err.cause?.message].filter(Boolean).join(': ')
    attempt++
    console.error(
      `  network error on ${url.pathname} (${lastErr}), retrying (${attempt}/${MAX_ATTEMPTS})`,
    )
    await sleep(2000 * attempt)
  }
  while (attempt < MAX_ATTEMPTS && rateWaits < MAX_RATE_WAITS) {
    let res: Response
    try {
      res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: opts.accept ?? 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'awesome-jev-pipeline',
        },
      })
    } catch (e) {
      await networkRetry(e)
      continue
    }
    if ((res.status === 404 || res.status === 409 || res.status === 422) && opts.allow404)
      return null
    // GitHub answers for a repo it has taken down with 403 "Repository access blocked" (451 for
    // a legal takedown). No wait lifts that, so it must not reach the rate-limit branch below:
    // one such repo used to sleep the whole job into its timeout. To callers it is a gone repo.
    if (res.status === 451 || (res.status === 403 && (await isBlocked(res)))) {
      console.error(`  access blocked on ${url.pathname}`)
      if (opts.allow404) return null
      throw new Error(`GitHub ${res.status} ${url}: access blocked`)
    }
    if (res.status === 403 || res.status === 429) {
      const reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000
      const retryAfter = Number(res.headers.get('retry-after') ?? 0) * 1000
      // Sleep the full reset window: waking early just burns another 403.
      const wait = Math.min(
        Math.max(retryAfter, reset ? reset - Date.now() + 1000 : 0, 15000),
        MAX_SLEEP_MS,
      )
      rateWaits++
      console.error(
        `  rate limited on ${url.pathname}, waiting ${Math.round(wait / 1000)}s (${rateWaits}/${MAX_RATE_WAITS})`,
      )
      await sleep(wait)
      continue
    }
    if (res.status >= 500) {
      lastErr = `HTTP ${res.status}`
      await sleep(2000 * (attempt + 1))
      attempt++
      continue
    }
    if (!res.ok) throw new Error(`GitHub ${res.status} ${url}: ${(await res.text()).slice(0, 200)}`)
    try {
      return (opts.raw ? await res.text() : await res.json()) as T
    } catch (e) {
      await networkRetry(e)
    }
  }
  throw new Error(`GitHub retries exhausted: ${url}${lastErr ? ` (last: ${lastErr})` : ''}`)
}

export type RepoLite = {
  full_name: string
  description: string | null
  topics: string[]
  language: string | null
  stargazers_count: number
  forks_count: number
  created_at: string
  pushed_at: string
  fork: boolean
  archived: boolean
  homepage: string | null
  owner: { login: string; type: string }
  license: { spdx_id: string } | null
}

/** Repo search, paginated up to `maxPages` (100/page, API caps at 1000 results). */
export async function searchRepos(q: string, maxPages = 10): Promise<RepoLite[]> {
  const out: RepoLite[] = []
  for (let page = 1; page <= maxPages; page++) {
    const j = await gh<{ items: RepoLite[]; total_count: number }>('/search/repositories', {
      q,
      per_page: 100,
      page,
    })
    if (!j) break
    out.push(...j.items)
    if (page === 1) console.error(`  search "${q}" total=${j.total_count}`)
    if (j.items.length < 100) break
    await sleep(2100) // search: 30 req/min
  }
  return out
}

/** Code search → distinct repo full_names. 10 req/min limit → slow. */
export async function searchCodeRepos(q: string, maxPages = 3): Promise<string[]> {
  const names = new Set<string>()
  for (let page = 1; page <= maxPages; page++) {
    const j = await gh<{ items: { repository: { full_name: string } }[]; total_count: number }>(
      '/search/code',
      { q, per_page: 100, page },
    )
    if (!j) break
    for (const it of j.items) names.add(it.repository.full_name)
    if (page === 1) console.error(`  code "${q}" total=${j.total_count}`)
    if (j.items.length < 100) break
    await sleep(6500) // code search: 10 req/min
  }
  await sleep(6500)
  return [...names]
}
