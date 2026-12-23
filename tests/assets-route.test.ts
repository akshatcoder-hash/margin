import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { db, schema } from "@/db"
import { getDocsAsset } from "@/routes/[_]assets/$hash"
import { hasDocsDb, requestFor } from "./context"
import { extensions, previewHost, siteHost } from "./site-hosts"

const seams = vi.hoisted((): { startConfig: unknown } => ({
    startConfig: undefined,
}))

vi.mock("@tanstack/react-start", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@tanstack/react-start")>()),
    createStart: (factory: () => unknown) => {
        const config = factory()
        seams.startConfig = config
        return config
    },
}))
vi.mock("@tanstack/react-start/server", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@tanstack/react-start/server")>()),
    getRequest: () => new Request("https://docs.test.invalid/"),
}))
vi.mock("@/instrument", () => ({ captureException: () => undefined }))
// Seeds many sites side by side: resolve each request's site by host.
vi.mock("#docs-extensions", () => import("./site-hosts"))

const middlewareSchema = z.object({
    options: z.object({
        server: z.custom<
            (args: {
                next: () => Promise<unknown>
                request: Request
            }) => Promise<unknown>
        >((value) => typeof value === "function"),
    }),
})

beforeEach(() => {
    seams.startConfig = undefined
    vi.resetModules()
})

async function securityHeadersMiddleware() {
    await import("../src/start")
    const config = z
        .object({ requestMiddleware: z.array(z.unknown()).min(3) })
        .parse(seams.startConfig)
    return middlewareSchema.parse(config.requestMiddleware[2])
}

async function throughSecurityHeaders(request: Request, response: Response) {
    const middleware = await securityHeadersMiddleware()
    const result = z.object({ response: z.instanceof(Response) }).parse(
        await middleware.options.server({
            next: async () => ({ response }),
            request,
        }),
    )
    return result.response
}

describe.skipIf(!hasDocsDb)("docs asset route isolation", () => {
    const siteId = randomUUID()
    const productionVersionId = randomUUID()
    const previewVersionId = randomUUID()
    const hash = "a".repeat(64)
    const previewSha = "abcdef0123456789abcdef0123456789abcdef01"
    // Unique per run so concurrent or aborted runs never collide on the slug.
    const slug = `asset-scope-${siteId.slice(0, 8)}`

    beforeEach(async () => {
        await db.insert(schema.docsSite).values({
            id: siteId,
            slug,
            name: "Asset Scope",
            analyticsMode: "off",
            status: "active",
        })
        await db.insert(schema.docsContentVersion).values([
            {
                id: productionVersionId,
                siteId: siteId,
                commitSha: "production-assets",
                kind: "production",
                seq: 1,
                status: "ready",
                searchCorpus: new Uint8Array(0),
            },
            {
                id: previewVersionId,
                siteId: siteId,
                commitSha: previewSha,
                kind: "preview",
                prNumber: 42,
                seq: 2,
                status: "ready",
                searchCorpus: new Uint8Array(0),
            },
        ])
        await db
            .update(schema.docsSite)
            .set({
                currentVersionId: productionVersionId,
                currentVersionSeq: 1,
            })
            .where(eq(schema.docsSite.id, siteId))
        await db.insert(schema.docsAsset).values([
            {
                id: randomUUID(),
                siteId: siteId,
                versionId: productionVersionId,
                path: "production.svg",
                contentHash: hash,
                mimeType: "image/svg+xml",
                bytes: Buffer.from("<svg><rect /></svg>"),
                byteSize: 19,
            },
            {
                id: randomUUID(),
                siteId: siteId,
                versionId: previewVersionId,
                path: "preview.svg",
                contentHash: hash,
                mimeType: "image/svg+xml",
                bytes: Buffer.from("<svg><circle /></svg>"),
                byteSize: 21,
            },
        ])
    })

    afterEach(async () => {
        delete extensions.readBlob
        await db.delete(schema.docsSite).where(eq(schema.docsSite.id, siteId))
    })

    it("serves a hosted video range without exposing a storage redirect", async () => {
        const id = randomUUID()
        const contentHash = "b".repeat(64)
        const url = "https://blob.example/video.mp4"
        const original = Buffer.alloc(300_000)
        original.set([7, 8, 9], 299_997)
        await db.insert(schema.docsAsset).values({
            id,
            siteId,
            versionId: productionVersionId,
            path: "video.mp4",
            mimeType: "video/mp4",
            contentHash,
            blobUrl: url,
            byteSize: original.length,
        })
        const read = vi.fn(async () => original.subarray(299_997))
        extensions.readBlob = read
        const request = requestFor(siteHost(slug), `/_assets/${contentHash}`)
        request.headers.set("Range", "bytes=-3")
        const response = await getDocsAsset({
            request,
            params: { hash: contentHash },
        })
        expect(read).toHaveBeenCalledWith({
            siteId,
            versionId: productionVersionId,
            url,
            asset: { id, contentHash, byteSize: original.length },
            range: { start: 299_997, end: 299_999 },
        })
        expect(response.status).toBe(206)
        expect(response.headers.get("content-range")).toBe(
            "bytes 299997-299999/300000",
        )
        expect(response.headers.has("location")).toBe(false)
        expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([
            7, 8, 9,
        ])
    })

    it("keeps the complete policy on the final stored SVG response", async () => {
        const request = requestFor(siteHost(slug), `/_assets/${hash}`)
        const response = await getDocsAsset({
            request,
            params: { hash },
        })
        expect(await response.clone().text()).toBe("<svg><rect /></svg>")

        const final = await throughSecurityHeaders(request, response)
        expect(final.headers.get("content-security-policy")).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
        )
    })

    it("keeps the complete policy on the final blob-proxied SVG response", async () => {
        const blobHash = randomUUID().replaceAll("-", "").repeat(2)
        const blobSvg = "<svg><circle /></svg>"
        await db.insert(schema.docsAsset).values({
            id: randomUUID(),
            siteId,
            versionId: productionVersionId,
            path: "blob.svg",
            contentHash: blobHash,
            mimeType: "image/svg+xml",
            blobUrl: `data:image/svg+xml;base64,${Buffer.from(blobSvg).toString("base64")}`,
            byteSize: blobSvg.length,
        })
        const request = requestFor(siteHost(slug), `/_assets/${blobHash}`)
        const response = await getDocsAsset({
            request,
            params: { hash: blobHash },
        })
        expect(await response.clone().text()).toBe(blobSvg)

        const final = await throughSecurityHeaders(request, response)
        expect(final.headers.get("content-security-policy")).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
        )
    })

    it("serves only the active version and sandboxes SVG responses", async () => {
        const production = await getDocsAsset({
            request: requestFor(siteHost(slug), `/_assets/${hash}`),
            params: { hash },
        })
        expect(await production.text()).toBe("<svg><rect /></svg>")
        expect(production.headers.get("content-security-policy")).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
        )

        const preview = await getDocsAsset({
            request: requestFor(
                previewHost(previewSha, slug),
                `/_assets/${hash}`,
            ),
            params: { hash },
        })
        expect(await preview.text()).toBe("<svg><circle /></svg>")
    })
})
