/**
 * In-flight page-render sharing for identical concurrent document GETs.
 *
 * While the first request is rendering, identical requests join its entry and
 * wait for the result. If nobody joined by the time the first render
 * resolves, the first response is returned untouched (no buffering, no tee)
 * and the entry is dropped. If followers did join, the first response streams
 * to its client through one tee branch while the other branch buffers the
 * same bytes for the followers. Entries live only while the render/buffer is
 * in flight, so this is not a cache. A failed, cancelled or non-shareable
 * first render resolves the entry to null and every follower runs its own
 * render (fallback): errors never poison retries and nobody hangs on a
 * failed stream. An entry still unsettled at the deadline resolves the same
 * way and is dropped, so a stuck leader cannot hold later requests forever;
 * its late answer serves only its own request.
 */
import type { SiteScope } from "./base-path"

export interface SharedHtmlResponse {
    pathname: string
    status: number
    statusText: string
    headers: [string, string][]
    body: ArrayBuffer
}

export interface CoalescableResult {
    request: Request
    pathname: string
    context: unknown
    response: Response
}

// Sharing is only a latency optimization: past this point a stalled render
// costs less as duplicate work than as a queue of requests waiting on it.
export const PAGE_RENDER_COALESCE_DEADLINE_MS = 15_000

// Only document routes are coalesced: API, asset, agent-file and static-file
// paths never run the page render.
const NON_PAGE_PATH =
    /^\/(?:api|_serverFn|_assets|_theme|\.well-known|og)(?:\/|$)|^\/(?:llms\.txt|llms-full\.txt|sitemap\.xml|sitemap\.md|AGENTS\.md|skill\.md|changes\.md|robots\.txt|manifest\.webmanifest|favicon\.ico)$|\.(?:md|xml|rss\.xml|pdf|json|txt|ico|webmanifest|css|js)$/i

// Registry fields feed branding, repository links and document scripts, so
// the resolved-site input is this whole shape rather than the row id alone.
function siteKey(site: SiteScope["site"] | undefined) {
    if (!site) return null
    return {
        id: site.id,
        slug: site.slug,
        name: site.name,
        description: site.description,
        repo: site.repo
            ? {
                  owner: site.repo.owner,
                  name: site.repo.name,
                  branch: site.repo.branch,
                  subdir: site.repo.subdir,
              }
            : null,
        analyticsEnabled: site.analyticsEnabled,
        webmcpEnabled: site.webmcpEnabled,
    }
}

// Rebuild the union: JSON key order is insertion order, which must not split
// two spellings of the same selector.
function versionSelectorKey(
    selector: SiteScope["versionSelector"] | undefined,
) {
    if (selector === undefined) return null
    if (selector === "current") return "current"
    return selector.kind === "commit"
        ? { kind: "commit", sha: selector.sha }
        : { kind: "preview", shaPrefix: selector.shaPrefix }
}

export function pageRenderCoalesceKey(
    request: Request,
    scope?: Partial<SiteScope>,
): string | null {
    if (request.method !== "GET") return null
    if (
        request.headers.has("cookie") ||
        request.headers.has("authorization") ||
        request.headers.has("if-none-match") ||
        request.headers.get("x-tsr-serverfn") === "true"
    )
        return null
    const url = new URL(request.url)
    if (NON_PAGE_PATH.test(url.pathname)) return null
    return JSON.stringify([
        request.headers.get("host") ?? "",
        request.headers.get("x-forwarded-host") ?? "",
        request.headers.get("x-forwarded-proto") ?? "",
        url.origin,
        url.pathname,
        url.search,
        request.headers.get("accept") ?? "",
        scope?.basePath ?? "",
        scope?.publicOrigin ?? "",
        siteKey(scope?.site),
        versionSelectorKey(scope?.versionSelector),
        scope?.preview === true,
    ])
}

interface Entry {
    promise: Promise<SharedHtmlResponse | null>
    joined: boolean
}

function shareableBody(response: Response): ReadableStream<Uint8Array> | null {
    if (
        response.status !== 200 ||
        !(response.headers.get("content-type") ?? "").includes("text/html") ||
        response.headers.has("set-cookie")
    )
        return null
    return response.body
}

async function readSharedBody(
    stream: ReadableStream<Uint8Array>,
    result: CoalescableResult,
): Promise<SharedHtmlResponse | null> {
    try {
        const reader = stream.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            total += value.byteLength
        }
        const body = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
            body.set(chunk, offset)
            offset += chunk.byteLength
        }
        const response = result.response
        return {
            pathname: result.pathname,
            status: response.status,
            statusText: response.statusText,
            headers: [...response.headers.entries()],
            body: body.buffer,
        }
    } catch {
        return null
    }
}

export function createPageRenderCoalescer() {
    const inFlight = new Map<string, Entry>()
    return async function coalesce(
        key: string,
        request: Request,
        render: () => Promise<CoalescableResult> | CoalescableResult,
        fallback: () => Promise<CoalescableResult> | CoalescableResult,
        followerContext?: unknown,
    ): Promise<CoalescableResult> {
        const existing = inFlight.get(key)
        if (existing) {
            existing.joined = true
            const shared = await existing.promise
            if (shared) {
                return {
                    request,
                    pathname: shared.pathname,
                    context: followerContext,
                    response: new Response(shared.body, {
                        status: shared.status,
                        statusText: shared.statusText,
                        headers: new Headers(shared.headers),
                    }),
                }
            }
            // The first render failed, was cancelled, or was not shareable:
            // run this request normally rather than propagating its outcome.
            return fallback()
        }
        let resolveShared!: (value: SharedHtmlResponse | null) => void
        const promise = new Promise<SharedHtmlResponse | null>((resolve) => {
            resolveShared = resolve
        })
        const entry: Entry = { promise, joined: false }
        inFlight.set(key, entry)
        const drop = () => {
            if (inFlight.get(key) === entry) inFlight.delete(key)
        }
        let settled = false
        let expired = false
        const settle = (value: SharedHtmlResponse | null) => {
            if (settled) return
            settled = true
            clearTimeout(deadline)
            resolveShared(value)
            drop()
        }
        const deadline = setTimeout(() => {
            expired = true
            settle(null)
        }, PAGE_RENDER_COALESCE_DEADLINE_MS)
        deadline.unref()
        const notShared = () => settle(null)
        let result: CoalescableResult
        try {
            result = await render()
        } catch (error) {
            notShared()
            throw error
        }
        // Past the deadline the entry is already gone and its followers are
        // rendering themselves; this late answer belongs only to its request.
        if (expired) return result
        // Nobody overlapped this render: return the response untouched, so a
        // normal single request pays no buffering/tee cost.
        const body = entry.joined ? shareableBody(result.response) : null
        if (!body) {
            notShared()
            return result
        }
        let branches: [ReadableStream<Uint8Array>, ReadableStream<Uint8Array>]
        try {
            branches = body.tee()
        } catch {
            notShared()
            return result
        }
        const [forClient, forBuffer] = branches
        void readSharedBody(forBuffer, result).then(settle)
        const response = result.response
        return {
            ...result,
            response: new Response(forClient, {
                status: response.status,
                statusText: response.statusText,
                headers: new Headers(response.headers),
            }),
        }
    }
}
