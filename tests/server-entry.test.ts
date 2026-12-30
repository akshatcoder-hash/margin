/**
 * The custom server entry (src/server.ts). Each request runs in its span; a
 * page render that throws is reported with its request, which the start
 * middlewares never see, and a sampled span's end hands Vercel the drain
 * that sends it. It also places every request under the site's base path
 * before the handler runs; tests/base-path-e2e.test.ts proves that against
 * the built server, and the cases here cover what the default extension
 * cannot produce.
 */
import { afterEach, expect, it, vi } from "vitest"
import type { SiteResolution } from "@/extensions/types"
import { type SiteScope, siteScope, withBase } from "@/lib/base-path"

const calls = vi.hoisted(() => {
    const state: {
        events: string[]
        scheduled: unknown[]
        drained: Promise<void>
        sampled: boolean
        seen: { path: string; prefixed: string }[]
        scopes: (SiteScope | undefined)[]
        captured: { error: unknown; url: string | undefined }[]
        respond: (request: Request) => Response
        basePath: string
        noindex: boolean
        lookupFails: boolean
        site: SiteResolution["site"]
        versionSelector: SiteResolution["versionSelector"]
        preview: boolean
    } = {
        events: [],
        captured: [],
        // Whether the request span's sampler keeps it.
        sampled: true,
        drained: Promise.resolve(),
        scheduled: [],
        seen: [],
        scopes: [],
        // What the Start handler answers; each case sets its own.
        respond: (_request: Request): Response => {
            throw new Error("render failed")
        },
        basePath: "",
        noindex: false,
        lookupFails: false,
        site: null,
        versionSelector: "current",
        preview: false,
    }
    return state
})

vi.mock("@tanstack/react-start/server", () => ({
    defaultStreamHandler: () => undefined,
    createStartHandler: () => (request: Request) => {
        calls.events.push("render")
        calls.seen.push({
            path: `${new URL(request.url).pathname}${new URL(request.url).search}`,
            prefixed: withBase("/y"),
        })
        calls.scopes.push(siteScope().getStore())
        return calls.respond(request)
    },
}))
vi.mock("@tanstack/react-start/server-entry", () => ({
    createServerEntry: (entry: unknown) => entry,
}))
vi.mock("#docs-extensions", () => ({
    extensions: {
        resolveSite: async (): Promise<SiteResolution> => {
            if (calls.lookupFails) throw new Error("registry unavailable")
            return {
                site: calls.site,
                versionSelector: calls.versionSelector,
                preview: calls.preview,
                canonicalHost: null,
                basePath: calls.basePath,
                publicOrigin: null,
                noindex: calls.noindex,
            }
        },
        // Answers the exact path the hosted plugin's proxy check uses.
        requestPolicy: (request: Request) => ({
            hstsPreload: false,
            cacheTag: null,
            preview: false,
            shortCircuit:
                new URL(request.url).pathname === "/_margin/proxy-check"
                    ? Response.json({ site: "acme" })
                    : null,
        }),
        telemetry: {},
    },
}))

vi.mock("@vercel/functions", () => ({
    waitUntil: (promise: unknown) => {
        calls.events.push("waitUntil")
        calls.scheduled.push(promise)
    },
}))
// A real tracer whose sampler each case picks, not the global provider.
vi.mock("../src/instrument", async () => {
    const { AlwaysOffSampler, AlwaysOnSampler, BasicTracerProvider } =
        await import("@opentelemetry/sdk-trace-base")
    const kept = new BasicTracerProvider({ sampler: new AlwaysOnSampler() })
    const dropped = new BasicTracerProvider({ sampler: new AlwaysOffSampler() })
    return {
        startTracing: () => {},
        withRequestReports: <T>(callback: () => T): T => callback(),
        tracer: () => (calls.sampled ? kept : dropped).getTracer("test"),
        captureException: (error: unknown, context?: { request?: Request }) => {
            calls.events.push("capture")
            calls.captured.push({ error, url: context?.request?.url })
        },
        flushTelemetry: () => {
            calls.events.push("flush")
            return calls.drained
        },
    }
})

afterEach(async () => {
    // A drain one case scheduled must not land in the next case's events.
    await Promise.all(calls.scheduled)
    calls.events.length = 0
    calls.scheduled.length = 0
    calls.captured.length = 0
    calls.sampled = true
    calls.seen.length = 0
    calls.scopes.length = 0
    calls.basePath = ""
    calls.noindex = false
    calls.lookupFails = false
    calls.site = null
    calls.versionSelector = "current"
    calls.preview = false
    calls.respond = () => {
        throw new Error("render failed")
    }
})

const entry = async () => (await import("../src/server")).default

function resolvedSite(id: string): NonNullable<SiteResolution["site"]> {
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

it("reports a page render's error with its request before rethrowing", async () => {
    const server = await entry()
    await expect(
        server.fetch(new Request("https://docs.test.invalid/guide")),
    ).rejects.toThrow("render failed")
    expect(calls.events).toEqual(["render", "capture", "waitUntil"])
    expect(calls.captured).toEqual([
        {
            error: expect.objectContaining({ message: "render failed" }),
            url: "https://docs.test.invalid/guide",
        },
    ])
})

it("drains telemetry after a sampled request span ends", async () => {
    calls.respond = () => new Response("page")
    const server = await entry()
    const res = await server.fetch(
        new Request("https://docs.test.invalid/guide"),
    )
    expect(await res.text()).toBe("page")
    expect(calls.events).toEqual(["render", "waitUntil"])

    await Promise.all(calls.scheduled)
    expect(calls.events).toEqual(["render", "waitUntil", "flush"])
})

it("keeps the function alive no longer for a span the sampler left out", async () => {
    calls.sampled = false
    calls.respond = () => new Response("page")
    const server = await entry()
    await server.fetch(new Request("https://docs.test.invalid/guide"))
    expect(calls.events).toEqual(["render"])
})

it("traces no Vercel health check", async () => {
    calls.respond = () => new Response("ok")
    const server = await entry()
    await server.fetch(new Request("https://docs.test.invalid/_vercel/ping"))
    // Sampled like any request (the case above drains), yet no span: no
    // drain is scheduled.
    expect(calls.events).toEqual(["render"])
})

it("places the extension's short-circuits behind the base path", async () => {
    calls.basePath = "/docs"
    calls.respond = () => new Response("handled")
    const server = await entry()
    const outside = await server.fetch(
        new Request("https://docs.test.invalid/_margin/proxy-check"),
    )
    expect(outside.status).toBe(308)
    expect(outside.headers.get("location")).toBe("/docs/_margin/proxy-check")
    await server.fetch(
        new Request("https://docs.test.invalid/docs/_margin/proxy-check"),
    )
    expect(calls.seen).toEqual([
        { path: "/_margin/proxy-check", prefixed: "/docs/y" },
    ])
})

it("carries each request's resolved site, version selector and preview flag in the site scope", async () => {
    const firstSite = resolvedSite("one")
    const secondSite = resolvedSite("two")
    calls.respond = () => new Response("page")
    const server = await entry()

    calls.site = firstSite
    await server.fetch(new Request("https://docs.test.invalid/guide"))
    calls.site = secondSite
    calls.versionSelector = { kind: "commit", sha: "abc123" }
    calls.preview = true
    await server.fetch(new Request("https://docs.test.invalid/guide"))

    expect(calls.scopes).toEqual([
        {
            basePath: "",
            publicOrigin: null,
            site: firstSite,
            versionSelector: "current",
            preview: false,
        },
        {
            basePath: "",
            publicOrigin: null,
            site: secondSite,
            versionSelector: { kind: "commit", sha: "abc123" },
            preview: true,
        },
    ])
})

it("serves at the root when the site lookup fails", async () => {
    calls.basePath = "/docs"
    calls.lookupFails = true
    calls.respond = () => new Response("handled")
    const server = await entry()
    const res = await server.fetch(
        new Request("https://docs.test.invalid/guide?tab=1"),
    )
    expect(await res.text()).toBe("handled")
    expect(calls.seen).toEqual([{ path: "/guide?tab=1", prefixed: "/y" }])
})

it("marks every response of a noindex site, keeping its cache headers", async () => {
    calls.noindex = true
    calls.basePath = "/docs"
    calls.respond = () =>
        new Response("page", {
            headers: { "Cache-Control": "public, max-age=60" },
        })
    const server = await entry()

    const res = await server.fetch(
        new Request("https://docs.test.invalid/docs/guide"),
    )

    expect(await res.text()).toBe("page")
    expect(res.headers.get("x-robots-tag")).toBe("noindex")
    expect(res.headers.get("cache-control")).toBe("public, max-age=60")
})

it("marks a noindex site served at the root too", async () => {
    calls.noindex = true
    calls.respond = () => new Response("page")
    const server = await entry()

    const res = await server.fetch(
        new Request("https://docs.test.invalid/guide"),
    )

    expect(res.headers.get("x-robots-tag")).toBe("noindex")
})

it("leaves an indexed site's responses unmarked", async () => {
    calls.respond = () => new Response("page")
    const server = await entry()

    const res = await server.fetch(
        new Request("https://docs.test.invalid/guide"),
    )

    expect(await res.text()).toBe("page")
    expect(res.headers.get("x-robots-tag")).toBeNull()
})
