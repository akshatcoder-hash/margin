import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, expect, test, vi } from "vitest"
import { db, schema } from "@/db"
import { resolveDocsContext } from "@/lib/source"
import { hasDocsDb, requestFor } from "./context"
import { siteHost } from "./site-hosts"

// Seeds many sites side by side: resolve each request's site by host.
vi.mock("#docs-extensions", () => import("./site-hosts"))

// A replica nothing listens for: every replica read fails to connect.
beforeAll(() => {
    process.env.DATABASE_REPLICA_URL =
        "postgres://margin:margin@127.0.0.1:1/docs"
})

afterAll(() => {
    delete process.env.DATABASE_REPLICA_URL
})

test.skipIf(!hasDocsDb)(
    "serves a version from the primary while the replica cannot be reached",
    async () => {
        const siteId = randomUUID()
        const versionId = randomUUID()
        const slug = `unreachable-${siteId}`
        await db.transaction(async (transaction) => {
            await transaction.insert(schema.docsSite).values({
                id: siteId,
                slug,
                name: "Unreachable replica",
                analyticsMode: "off",
                status: "active",
            })
            await transaction.insert(schema.docsContentVersion).values({
                id: versionId,
                siteId,
                commitSha: "unreachable",
                seq: 1,
                status: "ready",
                searchCorpus: new Uint8Array(0),
                config: { name: "Unreachable replica" },
            })
            await transaction.insert(schema.docsPage).values({
                id: randomUUID(),
                versionId,
                siteId,
                path: "index.mdx",
                url: "/",
                servedUrl: "/",
                slugs: [],
                title: "From the primary",
                frontmatter: {},
                source: "# From the primary\n",
                processedMarkdown: "# From the primary\n",
                hidden: false,
                hast: { type: "root", children: [] },
                structuredData: { headings: [], contents: [] },
                toc: [],
                lastModified: new Date("2026-09-01T00:00:00.000Z"),
                publishedAt: new Date("2026-09-01T00:00:00.000Z"),
            })
            await transaction
                .update(schema.docsSite)
                .set({ currentVersionId: versionId })
                .where(eq(schema.docsSite.id, siteId))
        })

        const ctx = await resolveDocsContext(requestFor(siteHost(slug)))

        expect(ctx.allPages.map((page) => page.data.pageTitle)).toEqual([
            "From the primary",
        ])
    },
)
