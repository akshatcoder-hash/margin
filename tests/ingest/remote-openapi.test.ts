import { createServer, type Server } from "node:http"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { compileDocs } from "@/ingest/compile"
import type {
    RemoteFetchHooks,
    RemoteFetchResponse,
} from "@/ingest/remote-assets"
import {
    collectRemoteOpenapiSpecUrls,
    fetchRemoteOpenapiSpec,
    resolveRemoteOpenapiSpecs,
} from "@/ingest/remote-openapi"
import type { DocsSnapshotFile } from "@/ingest/snapshot"

const specObject = {
    openapi: "3.1.0",
    info: { title: "Fixture API", version: "1.0.0" },
    servers: [{ url: "https://api.example.com" }],
    paths: {
        "/ping": {
            get: {
                operationId: "ping",
                summary: "Ping",
                responses: { "200": { description: "ok" } },
            },
        },
    },
}
const specJson = JSON.stringify(specObject)

function specJsonWithBytes(bytes: number): string {
    const base = JSON.stringify({
        ...specObject,
        info: { ...specObject.info, description: "" },
    })
    const padding = bytes - Buffer.byteLength(base)
    if (padding < 0) throw new Error("fixture spec is already too large")
    const padded = JSON.stringify({
        ...specObject,
        info: { ...specObject.info, description: "x".repeat(padding) },
    })
    if (Buffer.byteLength(padded) !== bytes)
        throw new Error("fixture spec padding is inconsistent")
    return padded
}

const specYaml = `openapi: 3.1.0
info:
  title: Fixture API
  version: 1.0.0
servers:
  - url: https://api.example.com
paths:
  /ping:
    get:
      operationId: ping
      summary: Ping
      responses:
        "200":
          description: ok
`

let server: Server
let fixturePort: number

beforeAll(async () => {
    server = createServer((request, response) => {
        const requestUrl = new URL(request.url ?? "/", "http://fixture.invalid")
        if (requestUrl.pathname === "/openapi.json") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(specJson)
            return
        }
        if (requestUrl.pathname === "/openapi.yaml") {
            response.writeHead(200, { "content-type": "application/yaml" })
            response.end(specYaml)
            return
        }
        if (
            requestUrl.pathname.startsWith("/padded-") &&
            requestUrl.pathname.endsWith(".json")
        ) {
            const bytes = Number(requestUrl.searchParams.get("bytes"))
            response.writeHead(200, { "content-type": "application/json" })
            const body = specJsonWithBytes(bytes)
            const split = Math.ceil(body.length / 2)
            response.write(body.slice(0, split))
            response.end(body.slice(split))
            return
        }
        if (
            requestUrl.pathname.startsWith("/whitespace-") &&
            requestUrl.pathname.endsWith(".json")
        ) {
            const bytes = Number(requestUrl.searchParams.get("bytes"))
            const baseBytes = Buffer.byteLength(specJson)
            if (!Number.isSafeInteger(bytes) || bytes < baseBytes) {
                response.writeHead(400)
                response.end()
                return
            }
            response.writeHead(200, { "content-type": "application/json" })
            response.write(specJson)
            let remaining = bytes - baseBytes
            while (remaining > 0) {
                const length = Math.min(64 * 1024, remaining)
                response.write(" ".repeat(length))
                remaining -= length
            }
            response.end()
            return
        }
        if (requestUrl.pathname === "/html") {
            response.writeHead(200, { "content-type": "text/html" })
            response.end("<html><body>not a spec</body></html>")
            return
        }
        if (requestUrl.pathname === "/broken.json") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end('{"openapi":"3.1.0",')
            return
        }
        if (requestUrl.pathname === "/not-openapi.json") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end('{"hello":"world"}')
            return
        }
        response.writeHead(404)
        response.end()
    })
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (typeof address !== "object" || address === null)
        throw new Error("fixture server has no address")
    fixturePort = address.port
})

afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
    })
})

function docsFiles(
    url: string,
    spec?: { path: string; content: string },
    openapi: unknown = [spec?.path ?? url],
): DocsSnapshotFile[] {
    const files: DocsSnapshotFile[] = [
        {
            path: "docs.json",
            kind: "text",
            content: JSON.stringify({
                name: "Fixture",
                openapi,
                navigation: { pages: ["index"] },
            }),
        },
        { path: "index.mdx", kind: "text", content: "# Home\n" },
    ]
    if (spec)
        files.push({ path: spec.path, kind: "text", content: spec.content })
    return files
}

function docsFilesForUrls(
    urls: string[],
    pages: string[] = ["index"],
): DocsSnapshotFile[] {
    return [
        {
            path: "docs.json",
            kind: "text",
            content: JSON.stringify({
                name: "Fixture",
                openapi: urls.map((url, index) => ({
                    id: `spec-${index}`,
                    spec: url,
                    path: `reference-${index}`,
                })),
                navigation: { pages },
            }),
        },
        { path: "index.mdx", kind: "text", content: "# Home\n" },
    ]
}

function frontmatterPageFile(path: string, url: string): DocsSnapshotFile {
    return {
        path,
        kind: "text",
        content: `---\ntitle: Ping\nopenapi: "${url} GET /ping"\n---\n\n# Ping\n`,
    }
}

function frontmatterFixtureFiles(url: string): DocsSnapshotFile[] {
    return [
        {
            path: "docs.json",
            kind: "text",
            content: JSON.stringify({
                name: "Fixture",
                navigation: { pages: ["index", "ping"] },
            }),
        },
        { path: "index.mdx", kind: "text", content: "# Home\n" },
        frontmatterPageFile("ping.mdx", url),
    ]
}

async function fetchFixture(
    requested: string,
    init: { signal: AbortSignal },
): Promise<RemoteFetchResponse> {
    const target = new URL(requested)
    return fetch(
        `http://127.0.0.1:${fixturePort}${target.pathname}${target.search}`,
        { signal: init.signal },
    )
}

function fixtureHooks(
    fetchImpl: RemoteFetchHooks["fetchImpl"] = fetchFixture,
): RemoteFetchHooks {
    return {
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl,
    }
}

async function resolveFixture(files: DocsSnapshotFile[]) {
    const remoteOpenapiSpecs = await resolveRemoteOpenapiSpecs(files, {
        hooks: fixtureHooks(),
    })
    return compileDocs(files, { remoteOpenapiSpecs })
}

async function compileRemote(url: string) {
    return resolveFixture(docsFiles(url))
}

describe("remote OpenAPI specs", () => {
    it("collects top-level, api, and navigation references", () => {
        const urls = collectRemoteOpenapiSpecUrls([
            {
                path: "docs.json",
                kind: "text",
                content: JSON.stringify({
                    name: "Fixture",
                    openapi: ["https://specs.example.com/top.json"],
                    api: { openapi: "https://specs.example.com/api.json" },
                    navigation: {
                        groups: [
                            {
                                group: "Group API",
                                openapi: "https://specs.example.com/group.json",
                            },
                            {
                                group: "Object API",
                                openapi: {
                                    source: "https://specs.example.com/object.json",
                                    directory: "reference",
                                },
                            },
                        ],
                    },
                }),
            },
        ])
        expect(new Set(urls)).toEqual(
            new Set([
                "https://specs.example.com/top.json",
                "https://specs.example.com/api.json",
                "https://specs.example.com/group.json",
                "https://specs.example.com/object.json",
            ]),
        )
    })

    it("collects remote references from page frontmatter", () => {
        const url = "https://specs.example.com/openapi.json"
        expect(
            collectRemoteOpenapiSpecUrls(frontmatterFixtureFiles(url)),
        ).toEqual([url])
    })

    it("fetches a JSON spec through the fixture server and compiles it", async () => {
        const compiled = await compileRemote(
            "https://specs.example.com/openapi.json",
        )
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        const page = compiled.pages.find((entry) => entry.kind === "openapi")
        expect(page?.title).toBe("Ping")
        expect(compiled.openapiDocuments[0]?.sourcePath).toBe(
            "https://specs.example.com/openapi.json",
        )
    })

    it("fetches and compiles a spec named only in page frontmatter", async () => {
        const url = "https://specs.example.com/openapi.json"
        const files = frontmatterFixtureFiles(url)
        let calls = 0
        const remoteOpenapiSpecs = await resolveRemoteOpenapiSpecs(files, {
            hooks: fixtureHooks(async (requested, init) => {
                calls += 1
                return fetchFixture(requested, init)
            }),
        })
        const compiled = await compileDocs(files, { remoteOpenapiSpecs })
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        expect(remoteOpenapiSpecs.get(url)?.ok).toBe(true)
        expect(calls).toBe(1)
        expect(compiled.openapiDocuments[0]?.origin).toBe("frontmatter")
        expect(
            compiled.pages.some((entry) => entry.openapiProps !== null),
        ).toBe(true)
    })

    it("accepts top-level string and object references", async () => {
        const url = "https://specs.example.com/openapi.json"
        for (const openapi of [url, { source: url, directory: "reference" }]) {
            const compiled = await resolveFixture(
                docsFiles(url, undefined, openapi),
            )
            if (!compiled.ok)
                throw new Error(JSON.stringify(compiled.violations))
            expect(
                compiled.pages.some(
                    (entry) =>
                        entry.kind === "openapi" && entry.title === "Ping",
                ),
            ).toBe(true)
        }
    })

    it("deduplicates the same URL across config positions", async () => {
        const url = "https://specs.example.com/openapi.json"
        const files = docsFiles(url)
        files[0] = {
            path: "docs.json",
            kind: "text",
            content: JSON.stringify({
                name: "Fixture",
                openapi: url,
                api: { openapi: url },
                navigation: { pages: ["index"] },
            }),
        }
        const compiled = await resolveFixture(files)
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        expect(
            compiled.pages.some(
                (entry) => entry.kind === "openapi" && entry.title === "Ping",
            ),
        ).toBe(true)
    })

    it("deduplicates repeated references before applying the count limit", async () => {
        const repeated = "https://specs.example.com/openapi.json"
        const others = Array.from(
            { length: 15 },
            (_, copy) =>
                `https://specs.example.com/padded-${copy}.json?bytes=300`,
        )
        const files = docsFilesForUrls(others, [
            "index",
            "ping-one",
            "ping-two",
        ])
        files.push(
            frontmatterPageFile("ping-one.mdx", repeated),
            frontmatterPageFile("ping-two.mdx", repeated),
        )
        let calls = 0
        const resolutions = await resolveRemoteOpenapiSpecs(files, {
            hooks: fixtureHooks(async (requested, init) => {
                calls += 1
                return fetchFixture(requested, init)
            }),
        })
        expect(calls).toBe(16)
        expect(resolutions.size).toBe(16)
        expect(resolutions.get(repeated)?.ok).toBe(true)
        expect([...resolutions.values()].every((entry) => entry.ok)).toBe(true)
    })

    it("admits unique specs through the count limit and rejects one past it", async () => {
        const urls = Array.from(
            { length: 17 },
            (_, copy) =>
                `https://specs.example.com/padded-${copy}.json?bytes=300`,
        )
        const atLimitFiles = docsFilesForUrls(urls.slice(0, 16))
        const overLimitFiles = docsFilesForUrls(urls)
        let atLimitCalls = 0
        const atLimit = await resolveRemoteOpenapiSpecs(atLimitFiles, {
            hooks: fixtureHooks(async (requested, init) => {
                atLimitCalls += 1
                return fetchFixture(requested, init)
            }),
        })
        expect(atLimitCalls).toBe(16)
        expect([...atLimit.values()].every((entry) => entry.ok)).toBe(true)

        let overLimitCalls = 0
        const overLimit = await resolveRemoteOpenapiSpecs(overLimitFiles, {
            hooks: fixtureHooks(async (requested, init) => {
                overLimitCalls += 1
                return fetchFixture(requested, init)
            }),
        })
        expect(overLimitCalls).toBe(16)
        expect(overLimit.size).toBe(17)
        const rejected = overLimit.get(urls[16])
        expect(rejected?.ok).toBe(false)
        if (rejected && !rejected.ok)
            expect(rejected.reason).toBe(
                "remote OpenAPI spec count exceeds the 16 unique-spec limit",
            )
        const compiled = await compileDocs(overLimitFiles, {
            remoteOpenapiSpecs: overLimit,
        })
        expect(compiled.ok).toBe(false)
        if (!compiled.ok)
            expect(
                compiled.violations.some(
                    (violation) =>
                        violation.path === urls[16] &&
                        violation.message ===
                            "remote OpenAPI spec count exceeds the 16 unique-spec limit",
                ),
            ).toBe(true)
    })

    it("counts streamed response bytes toward the total input cap", async () => {
        const quarter = 8 * 1024 * 1024
        const urls = ["first", "second", "third", "fourth"].map(
            (name) =>
                `https://specs.example.com/whitespace-${name}.json?bytes=${quarter}`,
        )
        const atLimit = await resolveRemoteOpenapiSpecs(
            docsFilesForUrls(urls),
            {
                hooks: fixtureHooks(),
            },
        )
        expect([...atLimit.values()].every((entry) => entry.ok)).toBe(true)

        const overUrls = [
            ...urls.slice(0, 3),
            `https://specs.example.com/whitespace-fourth.json?bytes=${quarter + 1}`,
        ]
        const contentLengths: Array<string | null> = []
        const overLimit = await resolveRemoteOpenapiSpecs(
            docsFilesForUrls(overUrls),
            {
                hooks: fixtureHooks(async (requested, init) => {
                    const response = await fetchFixture(requested, init)
                    contentLengths.push(response.headers.get("content-length"))
                    return response
                }),
            },
        )
        expect(contentLengths).toEqual([null, null, null, null])
        const failures = [...overLimit.values()].flatMap((entry) =>
            entry.ok
                ? []
                : [{ reason: entry.reason, limit: entry.limit === true }],
        )
        expect(failures.length).toBeGreaterThan(0)
        expect(
            failures.every(
                ({ reason, limit }) =>
                    reason ===
                        "remote OpenAPI spec input exceeds the 32MB total size limit" &&
                    limit,
            ),
        ).toBe(true)
    })

    it("caps simultaneous fetches", async () => {
        const urls = Array.from(
            { length: 6 },
            (_, copy) =>
                `https://specs.example.com/padded-${copy}.json?bytes=300`,
        )
        let active = 0
        let maxActive = 0
        let calls = 0
        const resolutions = await resolveRemoteOpenapiSpecs(
            docsFilesForUrls(urls),
            {
                hooks: fixtureHooks(async (requested, init) => {
                    calls += 1
                    active += 1
                    maxActive = Math.max(maxActive, active)
                    try {
                        await new Promise((resolve) => setTimeout(resolve, 5))
                        return await fetchFixture(requested, init)
                    } finally {
                        active -= 1
                    }
                }),
            },
        )
        expect(calls).toBe(urls.length)
        expect(maxActive).toBe(4)
        expect([...resolutions.values()].every((entry) => entry.ok)).toBe(true)
    })

    it("parses YAML without requiring a local vendored copy", async () => {
        const compiled = await compileRemote(
            "https://specs.example.com/openapi.yaml",
        )
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        expect(
            compiled.pages.some(
                (entry) => entry.kind === "openapi" && entry.title === "Ping",
            ),
        ).toBe(true)
    })

    it("produces the same pages as the vendored spec", async () => {
        const remote = await compileRemote(
            "https://specs.example.com/openapi.json",
        )
        const local = await compileDocs(
            docsFiles("", { path: "openapi.json", content: specJson }),
        )
        if (!remote.ok || !local.ok)
            throw new Error("fixture compilation failed")
        expect(remote.pages).toEqual(local.pages)
        expect(remote.metas).toEqual(local.metas)
    })

    it("warns and skips invalid 200 responses without a fallback", async () => {
        for (const path of ["/html", "/broken.json", "/not-openapi.json"]) {
            const compiled = await compileRemote(
                `https://specs.example.com${path}`,
            )
            if (!compiled.ok)
                throw new Error(JSON.stringify(compiled.violations))
            expect(
                compiled.pages.some((entry) => entry.kind === "openapi"),
            ).toBe(false)
            expect(
                compiled.diagnostics.some(
                    (diagnostic) =>
                        diagnostic.severity === "warn" &&
                        diagnostic.message.includes(
                            "remote OpenAPI spec fetch failed",
                        ),
                ),
            ).toBe(true)
        }
    })

    it("reuses the last good copy for invalid 200 responses", async () => {
        for (const path of ["/html", "/broken.json", "/not-openapi.json"]) {
            const url = `https://specs.example.com${path}`
            const files = docsFiles(url)
            const remoteOpenapiSpecs = await resolveRemoteOpenapiSpecs(files, {
                fallbacks: new Map([[url, specJson]]),
                hooks: {
                    resolve: async () => [
                        { address: "93.184.216.34", family: 4 },
                    ],
                    fetchImpl: async (requested, init) => {
                        const target = new URL(requested)
                        return fetch(
                            `http://127.0.0.1:${fixturePort}${target.pathname}${target.search}`,
                            { signal: init.signal },
                        )
                    },
                },
            })
            const compiled = await compileDocs(files, { remoteOpenapiSpecs })
            if (!compiled.ok)
                throw new Error(JSON.stringify(compiled.violations))
            expect(
                compiled.pages.some(
                    (entry) =>
                        entry.kind === "openapi" && entry.title === "Ping",
                ),
            ).toBe(true)
            expect(
                compiled.diagnostics.some((diagnostic) =>
                    diagnostic.message.includes("reusing the last good copy"),
                ),
            ).toBe(true)
        }
    })

    it("follows a redirect after validating its target", async () => {
        const paths: string[] = []
        const result = await fetchRemoteOpenapiSpec(
            "https://specs.example.com/redirect.json",
            fixtureHooks(async (requested, init) => {
                const target = new URL(requested)
                paths.push(target.pathname)
                if (target.pathname === "/redirect.json")
                    return new Response(null, {
                        status: 302,
                        headers: { location: "/openapi.json" },
                    })
                return fetchFixture(requested, init)
            }),
        )
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.content).toBe(specJson)
        expect(paths).toEqual(["/redirect.json", "/openapi.json"])
    })

    it("rejects a redirect chain past the hop cap", async () => {
        let calls = 0
        const result = await fetchRemoteOpenapiSpec(
            "https://specs.example.com/loop.json",
            fixtureHooks(async () => {
                calls += 1
                return new Response(null, {
                    status: 302,
                    headers: { location: "/loop.json" },
                })
            }),
        )
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.reason).toBe("too many redirects")
        expect(calls).toBe(4)
    })

    it("times out a stalled fetch", async () => {
        vi.useFakeTimers()
        try {
            const pending = fetchRemoteOpenapiSpec(
                "https://specs.example.com/stalled.json",
                fixtureHooks(
                    async () =>
                        new Promise<RemoteFetchResponse>(() => undefined),
                ),
            )
            await vi.advanceTimersByTimeAsync(10_000)
            const result = await pending
            expect(result.ok).toBe(false)
            if (!result.ok) expect(result.reason).toBe("fetch timed out")
        } finally {
            vi.useRealTimers()
        }
    })

    it("rejects a hostname that resolves to a private address", async () => {
        let calls = 0
        const result = await fetchRemoteOpenapiSpec(
            "https://specs.example.com/openapi.json",
            {
                resolve: async () => [{ address: "10.0.0.8", family: 4 }],
                fetchImpl: async (requested, init) => {
                    calls += 1
                    return fetchFixture(requested, init)
                },
            },
        )
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.reason).toContain("non-public")
        expect(calls).toBe(0)
    })

    it("rejects a private IP", async () => {
        const result = await fetchRemoteOpenapiSpec(
            "https://127.0.0.1/openapi.json",
        )
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.reason).toContain("not public")
    })

    it("rejects a redirect to a private IP", async () => {
        const result = await fetchRemoteOpenapiSpec(
            "https://specs.example.com/openapi.json",
            {
                resolve: async () => [{ address: "93.184.216.34", family: 4 }],
                fetchImpl: async () =>
                    new Response(null, {
                        status: 302,
                        headers: { location: "https://127.0.0.1/openapi.json" },
                    }),
            },
        )
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.reason).toContain("not public")
    })

    it("rejects http and responses over the 10MB cap", async () => {
        const http = await fetchRemoteOpenapiSpec(
            "http://specs.example.com/openapi.json",
        )
        expect(http.ok).toBe(false)
        const oversized = await fetchRemoteOpenapiSpec(
            "https://specs.example.com/openapi.json",
            {
                resolve: async () => [{ address: "93.184.216.34", family: 4 }],
                fetchImpl: async () =>
                    new Response("", {
                        status: 200,
                        headers: {
                            "content-length": String(10 * 1024 * 1024 + 1),
                        },
                    }),
            },
        )
        expect(oversized.ok).toBe(false)
        if (!oversized.ok) expect(oversized.reason).toContain("10MB")
    })

    it("turns a fetch failure into an ingest warning", async () => {
        const url = "https://specs.example.com/openapi.json"
        const files = docsFiles(url)
        const remoteOpenapiSpecs = await resolveRemoteOpenapiSpecs(files, {
            hooks: {
                resolve: async () => [{ address: "93.184.216.34", family: 4 }],
                fetchImpl: async () => new Response("no", { status: 500 }),
            },
        })
        const compiled = await compileDocs(files, { remoteOpenapiSpecs })
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        expect(compiled.pages.some((entry) => entry.kind === "openapi")).toBe(
            false,
        )
        expect(
            compiled.diagnostics.some(
                (diagnostic) =>
                    diagnostic.severity === "warn" &&
                    diagnostic.message.includes(
                        "remote OpenAPI spec fetch failed",
                    ),
            ),
        ).toBe(true)
    })

    it("reuses the last good copy when the fetch fails", async () => {
        const url = "https://specs.example.com/openapi.json"
        const files = docsFiles(url)
        const remoteOpenapiSpecs = await resolveRemoteOpenapiSpecs(files, {
            fallbacks: new Map([[url, specJson]]),
            hooks: {
                resolve: async () => [{ address: "93.184.216.34", family: 4 }],
                fetchImpl: async () => new Response("no", { status: 500 }),
            },
        })
        const compiled = await compileDocs(files, { remoteOpenapiSpecs })
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        expect(compiled.pages.some((entry) => entry.kind === "openapi")).toBe(
            true,
        )
        expect(
            compiled.diagnostics.some((diagnostic) =>
                diagnostic.message.includes("reusing the last good copy"),
            ),
        ).toBe(true)
    })
})
