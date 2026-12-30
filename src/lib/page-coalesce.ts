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
 * failed stream.
 */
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

const NON_PAGE_PATH =
    /^\/(?:api|_serverFn|_assets|_theme|\.well-known|og)(?:\/|$)|^\/(?:llms\.txt|llms-full\.txt|sitemap\.xml|sitemap\.md|AGENTS\.md|skill\.md|changes\.md|robots\.txt|manifest\.webmanifest|favicon\.ico)$|\.(?:md|xml|rss\.xml|pdf|json|txt|ico|webmanifest|css|js)$/i

export function pageRenderCoalesceKey(
    request: Request,
    scope?: { basePath?: string; publicOrigin?: string | null },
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
    ])
}

interface Entry {
    promise: Promise<SharedHtmlResponse | null>
    followers: number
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
            existing.followers += 1
            const shared = await existing.promise.catch(() => null)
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
        let settled = false
        const settle = (value: SharedHtmlResponse | null) => {
            if (settled) return
            settled = true
            resolveShared(value)
        }
        const promise = new Promise<SharedHtmlResponse | null>((resolve) => {
            resolveShared = resolve
        })
        const entry: Entry = { promise, followers: 0 }
        inFlight.set(key, entry)
        const drop = () => {
            if (inFlight.get(key) === entry) inFlight.delete(key)
        }
        let result: CoalescableResult
        try {
            result = await render()
        } catch (error) {
            settle(null)
            drop()
            throw error
        }
        // Nobody overlapped this render: return the response untouched, so a
        // normal single request pays no buffering/tee cost.
        if (entry.followers === 0) {
            settle(null)
            drop()
            return result
        }
        const response = result.response
        const contentType = response.headers.get("content-type") ?? ""
        if (
            response.status !== 200 ||
            !contentType.includes("text/html") ||
            response.headers.has("set-cookie") ||
            response.body === null
        ) {
            settle(null)
            drop()
            return result
        }
        let branches: [ReadableStream<Uint8Array>, ReadableStream<Uint8Array>]
        try {
            branches = response.body.tee()
        } catch {
            settle(null)
            drop()
            return result
        }
        const [forClient, forBuffer] = branches
        void (async () => {
            try {
                const reader = forBuffer.getReader()
                const chunks: Uint8Array[] = []
                let total = 0
                for (;;) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (value !== undefined) {
                        chunks.push(value)
                        total += value.byteLength
                    }
                }
                const body = new Uint8Array(total)
                let offset = 0
                for (const chunk of chunks) {
                    body.set(chunk, offset)
                    offset += chunk.byteLength
                }
                settle({
                    pathname: result.pathname,
                    status: response.status,
                    statusText: response.statusText,
                    headers: [...response.headers.entries()],
                    body: body.buffer,
                })
            } catch {
                settle(null)
            } finally {
                drop()
            }
        })()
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
