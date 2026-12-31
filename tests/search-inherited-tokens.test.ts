import { randomUUID } from "node:crypto"
import { gzipSync } from "node:zlib"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { db, schema } from "@/db"
import { searchServerFor } from "@/lib/agent-content"
import { resolveDocsContext } from "@/lib/source"
import { hasDocsDb, requestFor } from "./context"
import { siteHost } from "./site-hosts"

vi.mock("#docs-extensions", () => import("./site-hosts"))

const { Route } = await import("@/routes/api/search")

const emptyNav = {
    language: null,
    tabs: [],
    anchors: [],
    dropdowns: [],
    versions: [],
    products: [],
    menu: [],
    global: null,
}

const localesManifest = [
    {
        locale: "en",
        default: true,
        directory: "",
        nav: emptyNav,
        versionsManifest: [],
    },
]

interface SeedPage {
    servedUrl: string
    title: string
    structuredData: {
        headings: { id: string; content: string }[]
        contents: { content: string }[]
    }
}

const searchRowsSchema = z.array(
    z.looseObject({
        type: z.string(),
        url: z.string(),
        content: z.string(),
    }),
)

type SearchRow = z.infer<typeof searchRowsSchema>[number]

function pathFor(servedUrl: string) {
    return `${servedUrl.slice(1) || "index"}.mdx`
}

function searchCorpusFor(pages: SeedPage[]) {
    return new Uint8Array(
        gzipSync(
            JSON.stringify({
                formatVersion: 1,
                entries: pages.map((page) => ({
                    path: pathFor(page.servedUrl),
                    structuredData: page.structuredData,
                })),
            }),
        ),
    )
}

async function seedSite(slugPrefix: string, pages: SeedPage[]) {
    const siteId = randomUUID()
    const versionId = randomUUID()
    const slug = `${slugPrefix}-${siteId}`
    await db.transaction(async (transaction) => {
        await transaction.insert(schema.docsSite).values({
            id: siteId,
            slug,
            name: "Search regression",
            analyticsMode: "off",
            status: "active",
        })
        await transaction.insert(schema.docsContentVersion).values({
            id: versionId,
            siteId,
            commitSha: `search-${slugPrefix}`,
            kind: "production",
            seq: 1,
            status: "ready",
            config: { name: "Search regression" },
            localesManifest,
            searchCorpus: searchCorpusFor(pages),
        })
        await transaction.insert(schema.docsPage).values(
            pages.map((page) => {
                const body = `# ${page.title}\n`
                return {
                    id: randomUUID(),
                    versionId,
                    siteId,
                    path: pathFor(page.servedUrl),
                    url: page.servedUrl,
                    servedUrl: page.servedUrl,
                    slugs: page.servedUrl.split("/").filter(Boolean),
                    localeLabel: null,
                    hidden: false,
                    title: page.title,
                    description: null,
                    frontmatter: {},
                    source: body,
                    processedMarkdown: body,
                    hast: { type: "root", children: [] },
                    structuredData: page.structuredData,
                    toc: [],
                    lastModified: new Date("2026-09-01T00:00:00.000Z"),
                    publishedAt: new Date("2026-09-01T00:00:00.000Z"),
                }
            }),
        )
        await transaction
            .update(schema.docsSite)
            .set({ currentVersionId: versionId })
            .where(eq(schema.docsSite.id, siteId))
    })
    return { siteId, hostname: siteHost(slug) }
}

async function dropSite(siteId: string) {
    await db.delete(schema.docsSite).where(eq(schema.docsSite.id, siteId))
}

async function searchRows(
    hostname: string,
    query: string,
): Promise<SearchRow[]> {
    const ctx = await resolveDocsContext(requestFor(hostname, "/"), [])
    const server = await searchServerFor(ctx, [])
    return searchRowsSchema.parse(await server.search(query, { limit: 30 }))
}

async function searchRouteRows(
    hostname: string,
    query: string,
): Promise<SearchRow[]> {
    const handlers = Route.options.server?.handlers
    if (!handlers || typeof handlers === "function")
        throw new Error("/api/search declares no handler map")
    const get = handlers.GET
    if (typeof get !== "function")
        throw new Error("/api/search declares no GET handler")
    const result = await get({
        request: requestFor(
            hostname,
            `/api/search?query=${encodeURIComponent(query)}`,
        ),
        params: {},
        pathname: "/api/search",
        context: undefined,
        next: () => {
            throw new Error("/api/search must answer itself")
        },
    })
    if (!(result instanceof Response))
        throw new Error("/api/search did not return a Response")
    expect(result.status).toBe(200)
    return searchRowsSchema.parse(await result.json())
}

function pageUrls(rows: SearchRow[]) {
    return rows.filter((row) => row.type === "page").map((row) => row.url)
}

function expectPages(rows: SearchRow[], urls: string[]) {
    const found = pageUrls(rows)
    for (const url of urls) expect(found).toContain(url)
}

function page(
    servedUrl: string,
    title: string,
    content: string,
    headings: SeedPage["structuredData"]["headings"] = [],
): SeedPage {
    return {
        servedUrl,
        title,
        structuredData: { headings, contents: [{ content }] },
    }
}

const constructorPages: SeedPage[] = [
    page(
        "/constructor-content",
        "Bridge guide",
        "The constructor initializes the bridge.",
    ),
    page("/constructor-title", "Constructor title page", "A title-only entry."),
    page("/constructor-heading", "Heading guide", "A heading-only entry.", [
        { id: "constructor-heading", content: "The constructor heading" },
    ]),
    page(
        "/plural",
        "Plural guide",
        "Constructors initialize the bridge fleet.",
    ),
]

const protoPages: SeedPage[] = [
    page("/proto", "Prototype guide", "The `__proto__` value is legacy."),
]

const ordinaryPages: SeedPage[] = [
    page("/guide", "Guide", "Run the installer and verify the output.", [
        { id: "install", content: "Install" },
    ]),
    page("/reference", "Reference", "Configuration options and examples."),
]

type SeededSite = Awaited<ReturnType<typeof seedSite>>

describe.skipIf(!hasDocsDb)("inherited object tokens in site search", () => {
    let constructorSite: SeededSite
    let protoSite: SeededSite
    let ordinarySite: SeededSite

    beforeAll(async () => {
        constructorSite = await seedSite("search-token", constructorPages)
        protoSite = await seedSite("search-proto", protoPages)
        ordinarySite = await seedSite("search-ordinary", ordinaryPages)
    })

    afterAll(async () => {
        await dropSite(constructorSite.siteId)
        await dropSite(protoSite.siteId)
        await dropSite(ordinarySite.siteId)
    })

    test("constructor content, titles, and headings answer the query matrix", async () => {
        const exactPages = [
            "/constructor-content",
            "/constructor-title",
            "/constructor-heading",
        ]
        const familyPages = [...exactPages, "/plural"]
        const constructorExpectations: [string, string[]][] = [
            ["", familyPages],
            ["constructor", familyPages],
            ["constr", familyPages],
            ["construct", familyPages],
            ["constructors", ["/plural"]],
            ["the constructor", exactPages],
            ["bridge", ["/constructor-content", "/plural"]],
        ]

        for (const [query, urls] of constructorExpectations) {
            const rows = await searchRows(constructorSite.hostname, query)
            expectPages(rows, urls)
        }
    })

    test("constructor results include content and heading rows", async () => {
        const rows = await searchRows(constructorSite.hostname, "constructor")
        expect(
            rows.some(
                (row) =>
                    row.type === "text" &&
                    row.content.includes(
                        "The constructor initializes the bridge.",
                    ),
            ),
        ).toBe(true)
        expect(
            rows.some(
                (row) =>
                    row.type === "heading" &&
                    row.content === "The constructor heading",
            ),
        ).toBe(true)
    })

    test("the search route returns constructor pages", async () => {
        const rows = await searchRouteRows(
            constructorSite.hostname,
            "constructor",
        )
        expectPages(rows, [
            "/constructor-content",
            "/constructor-title",
            "/constructor-heading",
        ])
    })

    test("an exact __proto__ query returns its page", async () => {
        const rows = await searchRouteRows(protoSite.hostname, "__proto__")
        expectPages(rows, ["/proto"])
    })

    test("ordinary pages keep ordinary results", async () => {
        expectPages(await searchRows(ordinarySite.hostname, ""), [
            "/guide",
            "/reference",
        ])

        const installRows = await searchRows(ordinarySite.hostname, "install")
        expectPages(installRows, ["/guide"])
        expect(pageUrls(installRows)).not.toContain("/reference")

        const configurationRows = await searchRows(
            ordinarySite.hostname,
            "configuration",
        )
        expectPages(configurationRows, ["/reference"])
        expect(pageUrls(configurationRows)).not.toContain("/guide")

        expect(await searchRows(ordinarySite.hostname, "missing")).toEqual([])
    })
})
