/**
 * A1 memoization semantics for pageBodyFor: body artifacts are cached per
 * immutable (site, version, page path) identity, misses are cached too, and
 * the cache stays isolated across paths, versions and sites.
 *
 * Tests run sequentially: the pg Pool spy sees every statement this worker
 * issues.
 */
import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { HastBody } from "@/components/hast-body"
import { db, schema } from "@/db"
import {
    type DocsPageArtifacts,
    pageBodyFor,
    resolveDocsContext,
} from "@/lib/source"
import { hasDocsDb, requestFor } from "./context"
import { siteHost } from "./site-hosts"

// Seeds many sites side by side: resolve each request's site by host.
vi.mock("#docs-extensions", () => import("./site-hosts"))

const queryTextSchema = z.union([
    z.string(),
    z.object({ text: z.string() }).transform((query) => query.text),
])

/** Run `run` and return every SQL statement the pool saw meanwhile. */
async function capture<T>(
    run: () => Promise<T>,
): Promise<{ result: T; statements: string[] }> {
    const spy = vi.spyOn(db.$client, "query")
    try {
        const result = await run()
        const statements = spy.mock.calls.flatMap((call) => {
            const parsed = queryTextSchema.safeParse(call[0])
            return parsed.success ? [parsed.data] : []
        })
        return { result, statements }
    } finally {
        spy.mockRestore()
    }
}

const readsDocsPage = (statement: string) =>
    statement.includes('from "docs_page"')

interface PageSeed {
    /** Source path, e.g. "guide.mdx". */
    path: string
    /** Served URL, e.g. "/guide". */
    servedUrl: string
    title: string
    /** Text embedded in the HAST body so artifacts are distinguishable. */
    body: string
    /** Optional compiled-JS fallback body instead of HAST. */
    compiledJs?: string
}

const hastFor = (text: string) => ({
    type: "root",
    children: [
        {
            type: "element",
            tagName: "p",
            properties: {},
            children: [{ type: "text", value: text }],
        },
    ],
})

function pageRow(siteId: string, versionId: string, page: PageSeed) {
    return {
        id: randomUUID(),
        versionId,
        siteId,
        path: page.path,
        url: page.servedUrl,
        servedUrl: page.servedUrl,
        slugs: page.servedUrl.split("/").filter(Boolean),
        localeLabel: null,
        hidden: false,
        updates: null,
        title: page.title,
        frontmatter: {},
        source: `# ${page.title}\n\n${page.body}\n`,
        processedMarkdown: `# ${page.title}\n\n${page.body}\n`,
        ...(page.compiledJs !== undefined
            ? { compiledJs: page.compiledJs }
            : { hast: hastFor(page.body) }),
        structuredData: {
            headings: [{ id: "setup", content: "Setup" }],
            contents: [],
        },
        toc: [],
        lastModified: new Date("2026-09-01T00:00:00.000Z"),
        publishedAt: new Date("2026-09-01T00:00:00.000Z"),
    }
}

function versionRow(
    siteId: string,
    versionId: string,
    commitSha: string,
    seq: number,
) {
    return {
        id: versionId,
        siteId,
        commitSha,
        kind: "production" as const,
        seq,
        status: "ready" as const,
        config: { name: "Page body cache" },
        searchCorpus: new Uint8Array(0),
    }
}

/** Seed a site at its first ready production version (the current one). */
async function seedSite(pages: PageSeed[]) {
    const siteId = randomUUID()
    const versionId = randomUUID()
    const slug = `pbc-${siteId}`
    await db.transaction(async (transaction) => {
        await transaction.insert(schema.docsSite).values({
            id: siteId,
            slug,
            name: "Page body cache",
            analyticsMode: "off",
            status: "active",
        })
        await transaction
            .insert(schema.docsContentVersion)
            .values(versionRow(siteId, versionId, "v1", 1))
        await transaction
            .insert(schema.docsPage)
            .values(pages.map((page) => pageRow(siteId, versionId, page)))
        await transaction
            .update(schema.docsSite)
            .set({ currentVersionId: versionId })
            .where(eq(schema.docsSite.id, siteId))
    })
    return { siteId, versionId, slug, hostname: siteHost(slug) }
}

/** Add another immutable version (with its own page rows) to a seeded site. */
async function insertVersion(
    siteId: string,
    input: { commitSha: string; seq: number; pages: PageSeed[] },
) {
    const versionId = randomUUID()
    await db.transaction(async (transaction) => {
        await transaction
            .insert(schema.docsContentVersion)
            .values(versionRow(siteId, versionId, input.commitSha, input.seq))
        await transaction
            .insert(schema.docsPage)
            .values(input.pages.map((page) => pageRow(siteId, versionId, page)))
    })
    return versionId
}

async function dropSite(siteId: string) {
    await db.delete(schema.docsSite).where(eq(schema.docsSite.id, siteId))
}

async function contextFor(hostname: string, path: string) {
    return resolveDocsContext(requestFor(hostname, path), [
        ...path.split("/").filter(Boolean),
    ])
}

/** HAST JSON of a cached body, for readable content assertions. */
function bodyText(artifacts: DocsPageArtifacts | null): string {
    if (artifacts?.body.kind !== "hast") return ""
    return artifacts.body.hastJson
}

const guide = (body: string): PageSeed => ({
    path: "guide.mdx",
    servedUrl: "/guide",
    title: "Guide",
    body,
})

describe.skipIf(!hasDocsDb)("pageBodyFor memoization", () => {
    test("a repeated page body is a cache hit and issues zero statements", async () => {
        const { siteId, hostname } = await seedSite([guide("Guide body")])
        try {
            const ctx = await contextFor(hostname, "/guide")
            const first = await pageBodyFor(ctx, "guide.mdx")
            expect(first).not.toBeNull()
            expect(bodyText(first)).toContain("Guide body")

            const { result: second, statements } = await capture(() =>
                pageBodyFor(ctx, "guide.mdx"),
            )
            expect(second).toEqual(first)
            expect(statements).toEqual([])
        } finally {
            await dropSite(siteId)
        }
    })

    test("concurrent cold reads of one page coalesce into one body query", async () => {
        const { siteId, hostname } = await seedSite([guide("Coalesced body")])
        try {
            const ctx = await contextFor(hostname, "/guide")
            const { result, statements } = await capture(() =>
                Promise.all([
                    pageBodyFor(ctx, "guide.mdx"),
                    pageBodyFor(ctx, "guide.mdx"),
                ]),
            )
            expect(result[1]).toEqual(result[0])
            expect(bodyText(result[0])).toContain("Coalesced body")
            expect(statements.filter(readsDocsPage)).toHaveLength(1)
        } finally {
            await dropSite(siteId)
        }
    })

    test("a different page path misses the cache and returns its own artifacts", async () => {
        const { siteId, hostname } = await seedSite([
            guide("Guide body"),
            {
                path: "index.mdx",
                servedUrl: "/",
                title: "Home",
                body: "Home body",
            },
        ])
        try {
            const ctx = await contextFor(hostname, "/guide")
            const guideArtifacts = await pageBodyFor(ctx, "guide.mdx")
            expect(bodyText(guideArtifacts)).toContain("Guide body")

            const { result: home, statements } = await capture(() =>
                pageBodyFor(ctx, "index.mdx"),
            )
            expect(bodyText(home)).toContain("Home body")
            expect(home).not.toEqual(guideArtifacts)
            expect(statements.filter(readsDocsPage)).toHaveLength(1)
        } finally {
            await dropSite(siteId)
        }
    })

    test("a second version of the same page does not reuse the first version's artifacts", async () => {
        const { siteId, versionId, hostname } = await seedSite([
            guide("Old version body"),
        ])
        try {
            const ctx = await contextFor(hostname, "/guide")
            const oldArtifacts = await pageBodyFor(ctx, "guide.mdx")
            expect(bodyText(oldArtifacts)).toContain("Old version body")

            const newVersionId = await insertVersion(siteId, {
                commitSha: "v2",
                seq: 2,
                pages: [guide("New version body")],
            })
            const newCtx = { ...ctx, versionId: newVersionId }
            const { result: newArtifacts, statements } = await capture(() =>
                pageBodyFor(newCtx, "guide.mdx"),
            )
            expect(bodyText(newArtifacts)).toContain("New version body")
            expect(newArtifacts).not.toEqual(oldArtifacts)
            expect(statements.filter(readsDocsPage)).toHaveLength(1)

            // The first version's entry is untouched.
            const { result: stillOld, statements: oldStatements } =
                await capture(() => pageBodyFor(ctx, "guide.mdx"))
            expect(bodyText(stillOld)).toContain("Old version body")
            expect(oldStatements).toEqual([])
            expect(versionId).not.toBe(newVersionId)
        } finally {
            await dropSite(siteId)
        }
    })

    test("two sites with the same page path never share cached artifacts", async () => {
        const owner = await seedSite([guide("Owner site body")])
        const other = await seedSite([guide("Other site body")])
        try {
            const ownerCtx = await contextFor(owner.hostname, "/guide")
            const otherCtx = await contextFor(other.hostname, "/guide")
            const ownerArtifacts = await pageBodyFor(ownerCtx, "guide.mdx")
            expect(bodyText(ownerArtifacts)).toContain("Owner site body")

            const { result: otherArtifacts, statements } = await capture(() =>
                pageBodyFor(otherCtx, "guide.mdx"),
            )
            expect(bodyText(otherArtifacts)).toContain("Other site body")
            expect(otherArtifacts).not.toEqual(ownerArtifacts)
            expect(statements.filter(readsDocsPage)).toHaveLength(1)

            const { result: ownerAgain, statements: ownerStatements } =
                await capture(() => pageBodyFor(ownerCtx, "guide.mdx"))
            expect(bodyText(ownerAgain)).toContain("Owner site body")
            expect(ownerStatements).toEqual([])
        } finally {
            await dropSite(owner.siteId)
            await dropSite(other.siteId)
        }
    })

    test("a missing page body returns null and the miss is memoized", async () => {
        const { siteId, hostname } = await seedSite([guide("Guide body")])
        try {
            const ctx = await contextFor(hostname, "/guide")
            const { result: first, statements: firstStatements } =
                await capture(() => pageBodyFor(ctx, "missing.mdx"))
            expect(first).toBeNull()
            expect(firstStatements.filter(readsDocsPage)).toHaveLength(1)

            const { result: second, statements: secondStatements } =
                await capture(() => pageBodyFor(ctx, "missing.mdx"))
            expect(second).toBeNull()
            expect(secondStatements).toEqual([])
        } finally {
            await dropSite(siteId)
        }
    })

    test("a content flip serves the new version's page body, not the old cached one", async () => {
        const { siteId, versionId, hostname } = await seedSite([
            guide("Old published body"),
        ])
        try {
            const before = await contextFor(hostname, "/guide")
            expect(before.versionId).toBe(versionId)
            const oldArtifacts = await pageBodyFor(before, "guide.mdx")
            expect(bodyText(oldArtifacts)).toContain("Old published body")

            const newVersionId = await insertVersion(siteId, {
                commitSha: "v2",
                seq: 2,
                pages: [guide("New published body")],
            })
            // Publish as the API does: supersede the old version and move the
            // site pointer in one transaction.
            await db.transaction(async (transaction) => {
                await transaction
                    .update(schema.docsContentVersion)
                    .set({ status: "superseded" })
                    .where(eq(schema.docsContentVersion.id, versionId))
                await transaction
                    .update(schema.docsSite)
                    .set({ currentVersionId: newVersionId })
                    .where(eq(schema.docsSite.id, siteId))
            })

            const after = await contextFor(hostname, "/guide")
            expect(after.versionId).toBe(newVersionId)
            const { result: newArtifacts, statements } = await capture(() =>
                pageBodyFor(after, "guide.mdx"),
            )
            expect(bodyText(newArtifacts)).toContain("New published body")
            expect(bodyText(newArtifacts)).not.toContain("Old published body")
            expect(newArtifacts).not.toEqual(oldArtifacts)
            expect(statements.filter(readsDocsPage)).toHaveLength(1)
        } finally {
            await dropSite(siteId)
        }
    })

    test("the page body cache is bounded to 256 entries and evicts the least recently used", {
        timeout: 60_000,
    }, async () => {
        const pages: PageSeed[] = Array.from({ length: 257 }, (_, index) => ({
            path: `page-${index}.mdx`,
            servedUrl: `/page-${index}`,
            title: `Page ${index}`,
            body: `Page body ${index}`,
        }))
        const { siteId, hostname } = await seedSite(pages)
        try {
            const ctx = await contextFor(hostname, "/page-0")
            for (let index = 0; index < pages.length; index += 1)
                await pageBodyFor(ctx, `page-${index}.mdx`)

            // The most recently read entry stays cached.
            const { result: last, statements: lastStatements } = await capture(
                () => pageBodyFor(ctx, "page-256.mdx"),
            )
            expect(bodyText(last)).toContain("Page body 256")
            expect(lastStatements).toEqual([])

            // The first entry was pushed out by the 257th distinct key.
            const { result: first, statements: firstStatements } =
                await capture(() => pageBodyFor(ctx, "page-0.mdx"))
            expect(bodyText(first)).toContain("Page body 0")
            expect(firstStatements.filter(readsDocsPage)).toHaveLength(1)

            // Re-reading page-0 refreshed its recency and evicted page-1.
            const { statements: evictedStatements } = await capture(() =>
                pageBodyFor(ctx, "page-1.mdx"),
            )
            expect(evictedStatements.filter(readsDocsPage)).toHaveLength(1)

            // The byte budget (maxSize 64 MiB with sizeCalculation) is part of
            // the same LRUCache config in src/lib/source.ts; exercising it
            // would need 64 MiB of body payloads, so the entry-count bound is
            // the observable half asserted here.
        } finally {
            await dropSite(siteId)
        }
    })
})

describe("HastBody rendered-tree memo", () => {
    test("distinct small hastJson inputs render deterministically", () => {
        const plain = JSON.stringify(hastFor("alpha"))
        const other = JSON.stringify(hastFor("beta"))
        const render = (hastJson: string) =>
            renderToStaticMarkup(createElement(HastBody, { hastJson }))

        const firstAlpha = render(plain)
        const secondAlpha = render(plain)
        expect(secondAlpha).toBe(firstAlpha)
        expect(firstAlpha).toBe("<p>alpha</p>")

        const firstBeta = render(other)
        const secondBeta = render(other)
        expect(secondBeta).toBe(firstBeta)
        expect(firstBeta).toBe("<p>beta</p>")
        expect(firstBeta).not.toBe(firstAlpha)
    })

    test("a repeated hastJson parses once across independent renders", () => {
        const hastJson = JSON.stringify(
            hastFor("memoized across independent renders"),
        )
        const render = () =>
            renderToStaticMarkup(createElement(HastBody, { hastJson }))
        const parse = vi.spyOn(JSON, "parse")
        try {
            expect(render()).toBe("<p>memoized across independent renders</p>")
            expect(render()).toBe("<p>memoized across independent renders</p>")
            expect(
                parse.mock.calls.filter(([input]) => input === hastJson),
            ).toHaveLength(1)
        } finally {
            parse.mockRestore()
        }
    })
})
