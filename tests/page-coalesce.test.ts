import { afterEach, describe, expect, test, vi } from "vitest"
import type { SiteScope } from "@/lib/base-path"
import {
    createPageRenderCoalescer,
    PAGE_RENDER_COALESCE_DEADLINE_MS,
    pageRenderCoalesceKey,
} from "@/lib/page-coalesce"

const request = new Request("http://docs.test/guide")
function htmlResult(html: string) {
    return {
        request,
        pathname: "/guide",
        context: {},
        response: new Response(html, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
        }),
    }
}

function deferred() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => (release = resolve))
    return { promise, release }
}

function site(id: string): NonNullable<SiteScope["site"]> {
    return {
        id,
        slug: `site-${id}`,
        name: `Site ${id}`,
        description: "",
        repo: null,
        analyticsEnabled: true,
        webmcpEnabled: false,
    }
}

function keyWithResolution(resolution: Partial<SiteScope>): string {
    const key = pageRenderCoalesceKey(new Request("https://docs.test/guide"), {
        basePath: "",
        publicOrigin: null,
        ...resolution,
    })
    if (!key) throw new Error("expected the document GET to be eligible")
    return key
}

afterEach(() => {
    vi.useRealTimers()
})

describe("page render coalesce eligibility", () => {
    const scope = { basePath: "", publicOrigin: null }
    const keyFor = (url = "https://docs.test/guide?x=1", init?: RequestInit) =>
        pageRenderCoalesceKey(new Request(url, init), scope)

    test("ordinary anonymous document GETs are eligible", () => {
        expect(keyFor()).toEqual(expect.any(String))
        expect(keyFor("https://docs.test/")).toEqual(expect.any(String))
    })

    test("credentialed requests are not eligible", () => {
        expect(
            keyFor(undefined, { headers: { cookie: "session=one" } }),
        ).toBeNull()
        expect(
            keyFor(undefined, {
                headers: { authorization: "Bearer token" },
            }),
        ).toBeNull()
    })

    test("non-GET, conditional and server-function requests are not eligible", () => {
        expect(keyFor(undefined, { method: "POST" })).toBeNull()
        expect(
            keyFor(undefined, { headers: { "if-none-match": '"etag"' } }),
        ).toBeNull()
        expect(
            keyFor(undefined, { headers: { "x-tsr-serverfn": "true" } }),
        ).toBeNull()
    })

    test.each([
        "/api/search",
        "/_serverFn/page",
        "/_assets/hash",
        "/_theme/hash.css",
        "/.well-known/mcp.json",
        "/og/docs/guide",
        "/llms.txt",
        "/guide.md",
        "/guide.rss.xml",
        "/guide.pdf",
        "/manifest.webmanifest",
    ])("%s is not eligible", (path) => {
        expect(keyFor(`https://docs.test${path}`)).toBeNull()
    })

    test("the key separates every request input the HTML render reads", () => {
        const url = "https://internal.test/guide?x=1"
        const base = keyFor(url)
        expect(base).not.toBeNull()
        expect(
            keyFor(url, { headers: { "x-forwarded-proto": "http" } }),
        ).not.toBe(base)
        expect(keyFor(url, { headers: { host: "other.test" } })).not.toBe(base)
        expect(
            keyFor(url, { headers: { "x-forwarded-host": "other.test" } }),
        ).not.toBe(base)
        expect(keyFor("https://internal.test/guide?x=2")).not.toBe(base)
        expect(keyFor(url, { headers: { accept: "text/markdown" } })).not.toBe(
            base,
        )
        const request = new Request(url)
        expect(
            pageRenderCoalesceKey(request, {
                basePath: "/docs",
                publicOrigin: null,
            }),
        ).not.toBe(base)
        expect(
            pageRenderCoalesceKey(request, {
                basePath: "",
                publicOrigin: "https://public.test",
            }),
        ).not.toBe(base)
    })

    test("the key separates the resolved site, version selector and preview flag", () => {
        const base = keyWithResolution({
            site: site("one"),
            versionSelector: "current",
            preview: false,
        })
        expect(
            keyWithResolution({
                site: site("two"),
                versionSelector: "current",
                preview: false,
            }),
        ).not.toBe(base)
        expect(
            keyWithResolution({
                site: site("one"),
                versionSelector: { kind: "commit", sha: "abc123" },
                preview: false,
            }),
        ).not.toBe(base)
        expect(
            keyWithResolution({
                site: site("one"),
                versionSelector: "current",
                preview: true,
            }),
        ).not.toBe(base)
        expect(
            keyWithResolution({
                site: null,
                versionSelector: "current",
                preview: false,
            }),
        ).not.toBe(base)
    })

    test("equivalent version selectors key the same however their object was written", () => {
        expect(
            keyWithResolution({
                versionSelector: { kind: "commit", sha: "abc123" },
            }),
        ).toBe(
            keyWithResolution({
                versionSelector: { sha: "abc123", kind: "commit" },
            }),
        )
    })
})

describe("page render in-flight coalescing", () => {
    test("concurrent identical renders run once and share the response bytes", async () => {
        const coalesce = createPageRenderCoalescer()
        let renders = 0
        const { promise: gate, release } = deferred()
        const render = async () => {
            renders += 1
            await gate
            return htmlResult("<p>same</p>")
        }
        const fallback = async () => htmlResult("<p>fallback</p>")
        const a = coalesce("k", request, render, fallback)
        const b = coalesce("k", request, render, fallback)
        release()
        const [ra, rb] = await Promise.all([a, b])
        expect(renders).toBe(1)
        expect(await ra.response.text()).toBe("<p>same</p>")
        expect(await rb.response.text()).toBe("<p>same</p>")
    })

    test("different resolved sites or version selectors never share a render", async () => {
        const coalesce = createPageRenderCoalescer()
        let renders = 0
        const { promise: gate, release } = deferred()
        const render = async () => {
            renders += 1
            await gate
            return htmlResult("<p>same url</p>")
        }
        const fallback = async () => htmlResult("<p>fallback</p>")
        const keys = [
            keyWithResolution({
                site: site("one"),
                versionSelector: "current",
                preview: false,
            }),
            keyWithResolution({
                site: site("two"),
                versionSelector: "current",
                preview: false,
            }),
            keyWithResolution({
                site: site("one"),
                versionSelector: { kind: "commit", sha: "abc123" },
                preview: false,
            }),
        ]
        const pending = keys.map((key) =>
            coalesce(key, request, render, fallback),
        )
        release()
        await Promise.all(pending)
        expect(renders).toBe(keys.length)
    })

    test("a later request renders again after a successful burst", async () => {
        const coalesce = createPageRenderCoalescer()
        let renders = 0
        const { promise: gate, release } = deferred()
        const render = async () => {
            renders += 1
            await gate
            return htmlResult("<p>same</p>")
        }
        const fallback = async () => htmlResult("<p>fallback</p>")
        const a = coalesce("k", request, render, fallback)
        const b = coalesce("k", request, render, fallback)
        release()
        await Promise.all([a, b])
        expect(renders).toBe(1)
        const later = await coalesce("k", request, render, fallback)
        expect(renders).toBe(2)
        expect(await later.response.text()).toBe("<p>same</p>")
    })

    test("a rejected first render does not poison followers or the next retry", async () => {
        const coalesce = createPageRenderCoalescer()
        let attempts = 0
        const { promise: gate, release } = deferred()
        const failing = async () => {
            attempts += 1
            await gate
            throw new Error("boom")
        }
        const fallback = async () => htmlResult("<p>recovered</p>")
        const a = coalesce("k", request, failing, fallback)
        const b = coalesce("k", request, failing, fallback)
        release()
        const [ra, rb] = await Promise.allSettled([a, b])
        expect(ra.status).toBe("rejected")
        expect(rb.status).toBe("fulfilled")
        if (rb.status === "fulfilled")
            expect(await rb.value.response.text()).toBe("<p>recovered</p>")
        expect(attempts).toBe(1)
        // Next request retries the render (the entry was deleted).
        const retry = await coalesce(
            "k",
            request,
            async () => htmlResult("<p>fresh</p>"),
            fallback,
        )
        expect(await retry.response.text()).toBe("<p>fresh</p>")
    })

    test("a non-200 first render is not shared; followers render themselves", async () => {
        const coalesce = createPageRenderCoalescer()
        let firstCalls = 0
        const { promise: gate, release } = deferred()
        const redirect = async () => {
            firstCalls += 1
            await gate
            return {
                ...htmlResult(""),
                response: new Response(null, {
                    status: 308,
                    headers: { location: "/new" },
                }),
            }
        }
        const fallback = async () => htmlResult("<p>own</p>")
        const a = coalesce("k", request, redirect, fallback)
        const b = coalesce("k", request, redirect, fallback)
        release()
        const [ra, rb] = await Promise.all([a, b])
        expect(firstCalls).toBe(1)
        expect(ra.response.status).toBe(308)
        expect(rb.response.status).toBe(200)
        expect(await rb.response.text()).toBe("<p>own</p>")
    })

    test("a 200 non-HTML first render is not shared", async () => {
        const coalesce = createPageRenderCoalescer()
        const { promise: gate, release } = deferred()
        const render = async () => {
            await gate
            return {
                ...htmlResult("markdown"),
                response: new Response("markdown", {
                    status: 200,
                    headers: { "content-type": "text/markdown; charset=utf-8" },
                }),
            }
        }
        const fallback = async () => htmlResult("<p>own</p>")
        const a = coalesce("k", request, render, fallback)
        const b = coalesce("k", request, render, fallback)
        release()
        const [ra, rb] = await Promise.all([a, b])
        expect(ra.response.headers.get("content-type")).toContain("markdown")
        expect(await ra.response.text()).toBe("markdown")
        expect(await rb.response.text()).toBe("<p>own</p>")
    })

    test("a Set-Cookie first render is not shared", async () => {
        const coalesce = createPageRenderCoalescer()
        const { promise: gate, release } = deferred()
        const render = async () => {
            await gate
            return {
                ...htmlResult("<p>personal</p>"),
                response: new Response("<p>personal</p>", {
                    status: 200,
                    headers: {
                        "content-type": "text/html; charset=utf-8",
                        "set-cookie": "session=one; Path=/; HttpOnly",
                    },
                }),
            }
        }
        const fallback = async () => htmlResult("<p>own</p>")
        const a = coalesce("k", request, render, fallback)
        const b = coalesce("k", request, render, fallback)
        release()
        const [ra, rb] = await Promise.all([a, b])
        expect(ra.response.headers.get("set-cookie")).toContain("session=one")
        expect(rb.response.headers.get("set-cookie")).toBeNull()
        expect(await rb.response.text()).toBe("<p>own</p>")
    })

    test("followers receive copies of the first response's status text and headers", async () => {
        const coalesce = createPageRenderCoalescer()
        const { promise: gate, release } = deferred()
        const render = async () => {
            await gate
            const response = new Response("<p>headed</p>", {
                status: 200,
                statusText: "Document Ready",
                headers: {
                    "content-type": "text/html; charset=utf-8",
                    "cache-control": "public, max-age=0, must-revalidate",
                    etag: '"page"',
                    vary: "Accept",
                },
            })
            response.headers.append("link", '</guide.md>; rel="alternate"')
            response.headers.append("link", '</sitemap.xml>; rel="sitemap"')
            return { ...htmlResult(""), response }
        }
        const fallback = async () => htmlResult("<p>fallback</p>")
        const a = coalesce("k", request, render, fallback)
        const b = coalesce("k", request, render, fallback)
        release()
        const [ra, rb] = await Promise.all([a, b])
        for (const result of [ra, rb]) {
            expect(result.response.status).toBe(200)
            expect(result.response.statusText).toBe("Document Ready")
            expect(result.response.headers.get("cache-control")).toBe(
                "public, max-age=0, must-revalidate",
            )
            expect(result.response.headers.get("etag")).toBe('"page"')
            expect(result.response.headers.get("vary")).toBe("Accept")
            expect(result.response.headers.get("link")).toBe(
                '</guide.md>; rel="alternate", </sitemap.xml>; rel="sitemap"',
            )
            expect(await result.response.text()).toBe("<p>headed</p>")
        }
    })

    test("a follower keeps its own context rather than the first request's", async () => {
        const coalesce = createPageRenderCoalescer()
        const leaderContext = { requestId: "leader" }
        const followerContext = { requestId: "follower" }
        const { promise: gate, release } = deferred()
        const render = async () => {
            await gate
            return { ...htmlResult("<p>same</p>"), context: leaderContext }
        }
        const fallback = async () => htmlResult("<p>fallback</p>")
        const a = coalesce("k", request, render, fallback, leaderContext)
        const b = coalesce("k", request, render, fallback, followerContext)
        release()
        const [ra, rb] = await Promise.all([a, b])
        expect(ra.context).toBe(leaderContext)
        expect(rb.context).toBe(followerContext)
    })

    test("a body that cannot be tee'd falls back and releases the entry", async () => {
        const coalesce = createPageRenderCoalescer()
        const { promise: gate, release } = deferred()
        const render = async () => {
            await gate
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(
                        new TextEncoder().encode("<p>locked</p>"),
                    )
                    controller.close()
                },
            })
            const response = new Response(stream, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
            })
            stream.getReader()
            return { ...htmlResult(""), response }
        }
        const fallback = async () => htmlResult("<p>own</p>")
        const a = coalesce("k", request, render, fallback)
        const b = coalesce("k", request, render, fallback)
        release()
        const [ra, rb] = await Promise.all([a, b])
        expect(ra.response.status).toBe(200)
        expect(await rb.response.text()).toBe("<p>own</p>")
        const retry = await coalesce(
            "k",
            request,
            async () => htmlResult("<p>fresh</p>"),
            fallback,
        )
        expect(await retry.response.text()).toBe("<p>fresh</p>")
    })

    test("a leader that never settles releases followers at the deadline and drops the entry", async () => {
        vi.useFakeTimers()
        const coalesce = createPageRenderCoalescer()
        let fallbacks = 0
        const stuck = () => new Promise<never>(() => {})
        const fallback = async () => {
            fallbacks += 1
            return htmlResult("<p>own</p>")
        }
        void coalesce("k", request, stuck, fallback)
        let followerSettled = false
        const follower = coalesce("k", request, stuck, fallback).then(
            (result) => {
                followerSettled = true
                return result
            },
        )

        await vi.advanceTimersByTimeAsync(PAGE_RENDER_COALESCE_DEADLINE_MS - 1)
        expect(followerSettled).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(followerSettled).toBe(true)

        const result = await follower
        expect(fallbacks).toBe(1)
        expect(await result.response.text()).toBe("<p>own</p>")

        let freshRenders = 0
        const fresh = await coalesce(
            "k",
            request,
            async () => {
                freshRenders += 1
                return htmlResult("<p>fresh</p>")
            },
            fallback,
        )
        expect(freshRenders).toBe(1)
        expect(await fresh.response.text()).toBe("<p>fresh</p>")
    })

    test("a late leader answer cannot displace the entry that replaced it", async () => {
        vi.useFakeTimers()
        const coalesce = createPageRenderCoalescer()
        const first = deferred()
        const replacement = deferred()
        let firstRenders = 0
        let replacementRenders = 0
        const fallback = async () => htmlResult("<p>own</p>")
        const firstRender = async () => {
            firstRenders += 1
            await first.promise
            return htmlResult("<p>late</p>")
        }
        const replacementRender = async () => {
            replacementRenders += 1
            await replacement.promise
            return htmlResult("<p>fresh</p>")
        }
        const leader = coalesce("k", request, firstRender, fallback)
        const follower = coalesce("k", request, firstRender, fallback)
        await vi.advanceTimersByTimeAsync(PAGE_RENDER_COALESCE_DEADLINE_MS)
        expect(await (await follower).response.text()).toBe("<p>own</p>")

        const replacementLeader = coalesce(
            "k",
            request,
            replacementRender,
            fallback,
        )
        expect(replacementRenders).toBe(1)
        first.release()
        const late = await leader
        expect(await late.response.text()).toBe("<p>late</p>")

        const joined = coalesce("k", request, replacementRender, fallback)
        expect(replacementRenders).toBe(1)
        replacement.release()
        const [fresh, shared] = await Promise.all([replacementLeader, joined])
        expect(await fresh.response.text()).toBe("<p>fresh</p>")
        expect(await shared.response.text()).toBe("<p>fresh</p>")
        expect(firstRenders).toBe(1)
        expect(replacementRenders).toBe(1)
    })
})
