import { describe, expect, test } from "vitest"
import {
    createPageRenderCoalescer,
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
})

describe("page render in-flight coalescing", () => {
    test("concurrent identical renders run once and share the response bytes", async () => {
        const coalesce = createPageRenderCoalescer()
        let renders = 0
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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

    test("a later request renders again after a successful burst", async () => {
        const coalesce = createPageRenderCoalescer()
        let renders = 0
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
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
})
