import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import { Client } from "pg"
import { afterAll, beforeAll, expect, test, vi } from "vitest"
import { createDb, db, readOnReplica, schema } from "@/db"
import { pageBodyFor, resolveDocsContext } from "@/lib/source"
import { hasDocsDb, requestFor } from "./context"
import { siteHost } from "./site-hosts"

// Seeds many sites side by side: resolve each request's site by host.
vi.mock("#docs-extensions", () => import("./site-hosts"))

/**
 * A version's rows never change once written, so serving reads them from
 * DATABASE_REPLICA_URL, and from the primary whenever the replica has not
 * replayed the version yet. The suite stands a second database in for the
 * replica: one that holds a version the primary also holds, or one that
 * does not hold it yet.
 */
const replicaName = `docs_replica_${randomUUID().replaceAll("-", "")}`
let replica: ReturnType<typeof createDb> | undefined

beforeAll(async () => {
    if (!hasDocsDb) return
    const primaryUrl = new URL(process.env.DATABASE_URL ?? "")
    const admin = new Client({ connectionString: primaryUrl.toString() })
    await admin.connect()
    await admin.query(`create database ${replicaName}`)
    await admin.end()
    const replicaUrl = new URL(primaryUrl)
    replicaUrl.pathname = `/${replicaName}`
    const migrator = new Client({ connectionString: replicaUrl.toString() })
    await migrator.connect()
    await migrate(drizzle({ client: migrator }), {
        migrationsFolder: resolve(import.meta.dirname, "../drizzle"),
    })
    await migrator.end()
    replica = createDb(replicaUrl.toString(), { max: 1 })
    process.env.DATABASE_REPLICA_URL = replicaUrl.toString()
})

afterAll(async () => {
    if (!hasDocsDb) return
    await replica?.$client.end()
    delete process.env.DATABASE_REPLICA_URL
    await db.execute(
        sql.raw(`drop database if exists ${replicaName} with (force)`),
    )
})

/** One live site serving one version of one page titled `title`, with the
 *  version's meta unless `meta` is false. */
async function seedVersion(
    client: ReturnType<typeof createDb>,
    ids: { siteId: string; versionId: string; slug: string },
    title: string,
    meta = true,
) {
    await client.transaction(async (transaction) => {
        await transaction.insert(schema.docsSite).values({
            id: ids.siteId,
            slug: ids.slug,
            name: "Replica reads",
            analyticsMode: "off",
            status: "active",
        })
        await transaction.insert(schema.docsContentVersion).values({
            id: ids.versionId,
            siteId: ids.siteId,
            commitSha: "replica",
            seq: 1,
            status: "ready",
            searchCorpus: new Uint8Array(0),
            config: { name: "Replica reads" },
        })
        await transaction.insert(schema.docsPage).values({
            id: randomUUID(),
            versionId: ids.versionId,
            siteId: ids.siteId,
            path: "index.mdx",
            url: "/",
            servedUrl: "/",
            slugs: [],
            title,
            frontmatter: {},
            source: `# ${title}\n`,
            processedMarkdown: `# ${title}\n`,
            hidden: false,
            hast: { type: "root", children: [] },
            structuredData: { headings: [], contents: [] },
            toc: [],
            lastModified: new Date("2026-09-01T00:00:00.000Z"),
            publishedAt: new Date("2026-09-01T00:00:00.000Z"),
        })
        if (meta)
            await transaction.insert(schema.docsMeta).values({
                id: randomUUID(),
                versionId: ids.versionId,
                path: "meta.json",
                data: { pages: ["index"] },
            })
        await transaction
            .update(schema.docsSite)
            .set({ currentVersionId: ids.versionId })
            .where(eq(schema.docsSite.id, ids.siteId))
    })
}

function newIds() {
    const siteId = randomUUID()
    return { siteId, versionId: randomUUID(), slug: `replica-${siteId}` }
}

test.skipIf(!hasDocsDb)(
    "serves a version the replica has not replayed yet from the primary",
    async () => {
        const ids = newIds()
        await seedVersion(db, ids, "Just published")

        const ctx = await resolveDocsContext(requestFor(siteHost(ids.slug)))

        expect(ctx.versionId).toBe(ids.versionId)
        expect(ctx.allPages.map((page) => page.data.pageTitle)).toEqual([
            "Just published",
        ])
        expect(await pageBodyFor(ctx, "index.mdx")).not.toBeNull()
    },
)

test.skipIf(!hasDocsDb)(
    "reads a version the replica holds from the replica",
    async () => {
        if (!replica) throw new Error("replica database not created")
        const ids = newIds()
        await seedVersion(db, ids, "Primary copy")
        await seedVersion(replica, ids, "Replica copy")

        const ctx = await resolveDocsContext(requestFor(siteHost(ids.slug)))

        expect(ctx.allPages.map((page) => page.data.pageTitle)).toEqual([
            "Replica copy",
        ])
    },
)

test.skipIf(!hasDocsDb)(
    "reads a version from the primary while the replica shows its pages but not its meta",
    async () => {
        if (!replica) throw new Error("replica database not created")
        const ids = newIds()
        await seedVersion(db, ids, "Primary copy")
        await seedVersion(replica, ids, "Replica copy", false)

        const ctx = await resolveDocsContext(requestFor(siteHost(ids.slug)))

        expect(ctx.allPages.map((page) => page.data.pageTitle)).toEqual([
            "Primary copy",
        ])
    },
)

test.skipIf(!hasDocsDb)(
    "reads the primary at once while every replica connection is busy",
    async () => {
        if (!replica) throw new Error("replica database not created")
        const ids = newIds()
        await seedVersion(db, ids, "Primary copy")
        await seedVersion(replica, ids, "Replica copy")
        const connections = Number(process.env.DATABASE_POOL_MAX ?? 2)
        const sleeping = Array.from({ length: connections }, () =>
            readOnReplica(
                (client) => client.execute(sql`select pg_sleep(3)`),
                () => false,
            ),
        )
        await vi.waitFor(
            async () => {
                const busy = await replica?.execute(
                    sql`select count(*)::int as n from pg_stat_activity where application_name = 'margin-replica' and query like '%pg_sleep%' and state = 'active'`,
                )
                expect(busy?.rows[0]?.n).toBe(connections)
            },
            { timeout: 2_000, interval: 50 },
        )

        const ctx = await resolveDocsContext(requestFor(siteHost(ids.slug)))

        expect(ctx.allPages.map((page) => page.data.pageTitle)).toEqual([
            "Primary copy",
        ])
        await Promise.all(sleeping)
    },
)

test.skipIf(!hasDocsDb)(
    "throws a query error the primary would raise too instead of rereading it there",
    async () => {
        const table = `primary_only_${randomUUID().replaceAll("-", "")}`
        await db.execute(sql.raw(`create table ${table} (id int)`))
        try {
            await expect(
                readOnReplica(
                    (client) =>
                        client.execute(sql.raw(`select id from ${table}`)),
                    () => false,
                ),
            ).rejects.toMatchObject({ cause: { code: "42P01" } })
        } finally {
            await db.execute(sql.raw(`drop table ${table}`))
        }
    },
)
