/**
 * A page's `<page>.agent.md` sibling is its agent rendition: ingested through
 * the REAL pipeline into a seeded Postgres, then read from every agent
 * surface in-process. A page with a sibling serves it; a page without one
 * serves the Markdown derived from the page; the sibling is never a page;
 * a sibling beside no page raises a diagnostic.
 */
import { randomUUID } from "node:crypto"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { and, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { db, schema } from "@/db"
import type { CompileDocsResult } from "@/ingest/compile"
import { llmsFullResponse, llmsIndexResponse } from "@/lib/llms-index"
import { buildMcpServer } from "@/lib/mcp-server"
import { getDocsMarkdown } from "../src/routes/{$}[.]md"
import { getAgentContext } from "../src/routes/api.agent.context.$"
import { hasDocsDb, requestFor } from "./context"
import { siteHost } from "./site-hosts"

vi.mock("#docs-extensions", () => import("./site-hosts"))

const siteId = randomUUID()
const slug = `rendition-${siteId}`
const hostname = siteHost(slug)

const RENDITION = "RENDITION_BODY_MARKER"
const DERIVED = "DERIVED_BODY_MARKER"

const files = [
    {
        path: "docs.json",
        kind: "text" as const,
        content: JSON.stringify({
            name: "Agent Rendition",
            "x-margin": { agents: { markdownFrontmatter: true } },
        }),
    },
    {
        path: "index.mdx",
        kind: "text" as const,
        content: "---\ntitle: Home\n---\n\nWelcome.\n",
    },
    {
        path: "guide.mdx",
        kind: "text" as const,
        content: `---\ntitle: Guide\ndescription: Set it up.\n---\n\n${DERIVED} for guide.\n`,
    },
    {
        path: "guide.agent.md",
        kind: "text" as const,
        content: `# Set it up\n\n## Do this\n\n1. ${RENDITION} for guide.\n`,
    },
    {
        path: "plain.mdx",
        kind: "text" as const,
        content: `---\ntitle: Plain\ndescription: A page with no rendition.\n---\n\n${DERIVED} for plain.\n`,
    },
    {
        path: "orphan.agent.md",
        kind: "text" as const,
        content: "# Nothing beside me\n",
    },
]

describe.skipIf(!hasDocsDb)("agent renditions", () => {
    let compiled: Extract<CompileDocsResult, { ok: true }>

    beforeAll(async () => {
        const { compileDocs } = await import("../src/ingest/compile")
        const { persistDocsVersion } = await import("../src/ingest/persist")
        const { buildSearchCorpus } = await import("../src/ingest/assets")
        const result = await compileDocs(files)
        if (!result.ok) throw new Error("rendition fixture failed to compile")
        compiled = result
        await db.insert(schema.docsSite).values({
            id: siteId,
            slug,
            name: "Agent Rendition",
            analyticsMode: "off",
            status: "active",
        })
        const persisted = await persistDocsVersion({
            siteId,
            commitSha: "agent-rendition",
            kind: "production",
            seq: 1,
            headCommittedAt: new Date(),
            pages: compiled.pages,
            metas: compiled.metas,
            openapiDocuments: compiled.openapiDocuments,
            skills: compiled.skills,
            assets: compiled.assets,
            config: compiled.config,
            diagnostics: compiled.diagnostics,
            navSource: compiled.navSource,
            themeTokens: compiled.themeTokens,
            themeCss: compiled.themeCss,
            fontCss: "",
            fontInputs: compiled.fontInputs,
            layoutPreset: compiled.layoutPreset,
            versionsManifest: compiled.versionsManifest,
            localesManifest: compiled.localesManifest,
            redirects: compiled.redirects,
            seo: compiled.seo,
            integrations: compiled.integrations,
            searchCorpus: buildSearchCorpus(compiled.pages).gzipped,
            searchCorpusUrl: null,
        })
        if (persisted.outcome !== "flipped")
            throw new Error(
                `rendition fixture not served: ${persisted.outcome}`,
            )
    }, 120_000)

    afterAll(async () => {
        await db.delete(schema.docsSite).where(eq(schema.docsSite.id, siteId))
    })

    it("serves the rendition from <page>.md under the frontmatter and index preamble", async () => {
        const response = await getDocsMarkdown({
            request: requestFor(hostname, "/guide.md"),
            params: { _splat: "guide" },
        })
        expect(response.status).toBe(200)
        const body = await response.text()
        expect(body).toContain(RENDITION)
        expect(body).not.toContain(DERIVED)
        expect(body.startsWith('---\ntitle: "Guide"\n')).toBe(true)
        expect(body).toContain("> ## Documentation Index")
        expect(body.indexOf("> ## Documentation Index")).toBeLessThan(
            body.indexOf(RENDITION),
        )
    })

    it("serves the derived Markdown from <page>.md for a page without a rendition", async () => {
        const response = await getDocsMarkdown({
            request: requestFor(hostname, "/plain.md"),
            params: { _splat: "plain" },
        })
        expect(response.status).toBe(200)
        const body = await response.text()
        expect(body).toContain(`${DERIVED} for plain.`)
        expect(body).not.toContain(RENDITION)
    })

    it("never serves a rendition as a page or lists it in the index", async () => {
        expect(compiled.pages.map((page) => page.path).sort()).toEqual([
            "guide.mdx",
            "index.mdx",
            "plain.mdx",
        ])
        const index = await (
            await llmsIndexResponse(requestFor(hostname, "/llms.txt"), [])
        ).text()
        expect(index).toContain("/guide.md")
        expect(index).not.toContain(".agent")
    })

    it("reports a rendition with no page beside it", () => {
        expect(
            compiled.diagnostics.filter(
                (diagnostic) => diagnostic.code === "agent_rendition_orphaned",
            ),
        ).toEqual([expect.objectContaining({ path: "orphan.agent.md" })])
    })

    const toolText = z.object({
        content: z.array(
            z.object({ type: z.literal("text"), text: z.string() }),
        ),
    })
    it.each([
        [
            "llms-full.txt",
            async () =>
                (
                    await llmsFullResponse(
                        requestFor(hostname, "/llms-full.txt"),
                        [],
                    )
                ).text(),
        ],
        [
            "MCP read_page",
            async () => {
                const client = new Client({ name: "rendition", version: "1" })
                const server = await buildMcpServer(
                    requestFor(hostname, "/api/mcp"),
                )
                const [clientTransport, serverTransport] =
                    InMemoryTransport.createLinkedPair()
                await Promise.all([
                    server.connect(serverTransport),
                    client.connect(clientTransport),
                ])
                try {
                    const result = toolText.parse(
                        await client.callTool({
                            name: "read_page",
                            arguments: { url: "/guide" },
                        }),
                    )
                    return result.content.map((part) => part.text).join("\n")
                } finally {
                    await client.close()
                }
            },
        ],
        [
            "the context bundle",
            async () => {
                const response = await getAgentContext({
                    request: requestFor(hostname, "/api/agent/context/guide"),
                    params: { _splat: "guide" },
                })
                return z
                    .object({ markdown: z.string() })
                    .parse(await response.json()).markdown
            },
        ],
    ])("serves the rendition from %s", async (_surface, read) => {
        const body = await read()
        expect(body).toContain(`${RENDITION} for guide.`)
        expect(body).not.toContain(`${DERIVED} for guide.`)
    })
})

describe("an agent rendition over the page size limit", () => {
    it("fails the ingest like an oversized page", async () => {
        const { compileDocs, MAX_PAGE_BYTES } = await import(
            "../src/ingest/compile"
        )
        const result = await compileDocs([
            {
                path: "guide.mdx",
                kind: "text",
                content: "---\ntitle: Guide\n---\n\nBody.\n",
            },
            {
                path: "guide.agent.md",
                kind: "text",
                content: `# Guide\n\n${"x".repeat(MAX_PAGE_BYTES)}\n`,
            },
        ])
        expect(result.ok).toBe(false)
        expect(result.ok ? [] : result.violations).toEqual([
            expect.objectContaining({ path: "guide.agent.md" }),
        ])
    })
})

// A served page keeps its date while its source, compiled rendition and agent
// rendition stay the same, and takes the new version's date when any of them
// changes. Ingest compares a digest of the stored version with one of the
// incoming files, so both sides must hash the same way.
describe.skipIf(!hasDocsDb)("page dates across versions", () => {
    const siteIds: string[] = []
    afterAll(async () => {
        for (const id of siteIds)
            await db.delete(schema.docsSite).where(eq(schema.docsSite.id, id))
    })

    const page = {
        path: "guide.mdx",
        kind: "text" as const,
        content: "---\ntitle: Guide\n---\n\nBody — naïve café, 文档.\n",
    }
    const rendition = (body: string) => ({
        path: "guide.agent.md",
        kind: "text" as const,
        content: body,
    })
    const first = new Date("2026-01-01T00:00:00.000Z")
    const second = new Date("2026-03-01T00:00:00.000Z")

    // Serves `versions` in order on a new site and returns the guide's row.
    async function serve(
        versions: ReadonlyArray<{
            files: ReadonlyArray<{
                path: string
                kind: "text"
                content: string
            }>
            at: Date
        }>,
    ) {
        const { compileDocs } = await import("../src/ingest/compile")
        const { persistDocsVersion } = await import("../src/ingest/persist")
        const { buildSearchCorpus } = await import("../src/ingest/assets")
        const siteId = randomUUID()
        siteIds.push(siteId)
        await db.insert(schema.docsSite).values({
            id: siteId,
            slug: `rendition-dates-${siteId}`,
            name: "Rendition Dates",
            analyticsMode: "off",
            status: "active",
        })
        for (const [index, version] of versions.entries()) {
            const seq = index + 1
            const result = await compileDocs([...version.files])
            if (!result.ok) throw new Error("dates fixture failed to compile")
            const persisted = await persistDocsVersion({
                siteId,
                commitSha: `rendition-dates-${seq}`,
                kind: "production",
                seq,
                headCommittedAt: version.at,
                pages: result.pages,
                metas: result.metas,
                openapiDocuments: result.openapiDocuments,
                skills: result.skills,
                assets: result.assets,
                config: result.config,
                diagnostics: result.diagnostics,
                navSource: result.navSource,
                themeTokens: result.themeTokens,
                themeCss: result.themeCss,
                fontCss: "",
                fontInputs: result.fontInputs,
                layoutPreset: result.layoutPreset,
                versionsManifest: result.versionsManifest,
                localesManifest: result.localesManifest,
                redirects: result.redirects,
                seo: result.seo,
                integrations: result.integrations,
                searchCorpus: buildSearchCorpus(result.pages).gzipped,
                searchCorpusUrl: null,
            })
            if (persisted.outcome !== "flipped")
                throw new Error(
                    `version ${seq} not served: ${persisted.outcome}`,
                )
        }
        const [row] = await db
            .select({
                agentMarkdown: schema.docsPage.agentMarkdown,
                lastModified: schema.docsPage.lastModified,
                publishedAt: schema.docsPage.publishedAt,
            })
            .from(schema.docsPage)
            .innerJoin(
                schema.docsSite,
                eq(schema.docsSite.currentVersionId, schema.docsPage.versionId),
            )
            .where(
                and(
                    eq(schema.docsSite.id, siteId),
                    eq(schema.docsPage.path, "guide.mdx"),
                ),
            )
        return row
    }

    it("keeps the date of a page whose files did not change", async () => {
        const files = [page, rendition("# Guide\n\nAgent body — 文档.\n")]
        const row = await serve([
            { files, at: first },
            { files, at: second },
        ])
        expect(row?.agentMarkdown).toContain("Agent body")
        expect(row?.lastModified.toISOString()).toBe(first.toISOString())
    }, 120_000)

    it("moves the date when only the agent rendition changed", async () => {
        const row = await serve([
            {
                files: [page, rendition("# Guide\n\nOld agent body.\n")],
                at: first,
            },
            {
                files: [page, rendition("# Guide\n\nNew agent body.\n")],
                at: second,
            },
        ])
        expect(row?.agentMarkdown).toContain("New agent body")
        expect(row?.lastModified.toISOString()).toBe(second.toISOString())
    }, 120_000)

    it("keeps the publish date when the page changes", async () => {
        const row = await serve([
            { files: [page], at: first },
            {
                files: [{ ...page, content: `${page.content}\nEdited.\n` }],
                at: second,
            },
        ])
        expect(row?.lastModified.toISOString()).toBe(second.toISOString())
        expect(row?.publishedAt.toISOString()).toBe(first.toISOString())
    }, 120_000)

    it("publishes a page on the version that first serves its path", async () => {
        const home = {
            path: "index.mdx",
            kind: "text" as const,
            content: "---\ntitle: Home\n---\n\nWelcome.\n",
        }
        const row = await serve([
            { files: [home], at: first },
            { files: [home, page], at: second },
        ])
        expect(row?.publishedAt.toISOString()).toBe(second.toISOString())
    }, 120_000)

    // An empty `.agent.md` replaces the page's agent body with nothing, so
    // adding one is a change: no rendition (null) differs from an empty one.
    it("moves the date when an empty agent rendition is added", async () => {
        const row = await serve([
            { files: [page], at: first },
            { files: [page, rendition("")], at: second },
        ])
        expect(row?.agentMarkdown).toBe("")
        expect(row?.lastModified.toISOString()).toBe(second.toISOString())
    }, 120_000)
})
