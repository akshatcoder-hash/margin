import { createServer, type Server } from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { compileDocs } from "@/ingest/compile"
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
        if (request.url === "/openapi.json") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(specJson)
            return
        }
        if (request.url === "/openapi.yaml") {
            response.writeHead(200, { "content-type": "application/yaml" })
            response.end(specYaml)
            return
        }
        if (request.url === "/html") {
            response.writeHead(200, { "content-type": "text/html" })
            response.end("<html><body>not a spec</body></html>")
            return
        }
        if (request.url === "/broken.json") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end('{"openapi":"3.1.0",')
            return
        }
        if (request.url === "/not-openapi.json") {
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

async function resolveFixture(files: DocsSnapshotFile[]) {
    const remoteOpenapiSpecs = await resolveRemoteOpenapiSpecs(files, {
        hooks: {
            resolve: async () => [{ address: "93.184.216.34", family: 4 }],
            fetchImpl: async (requested, init) => {
                const target = new URL(requested)
                return fetch(
                    `http://127.0.0.1:${fixturePort}${target.pathname}${target.search}`,
                    { signal: init.signal },
                )
            },
        },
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
