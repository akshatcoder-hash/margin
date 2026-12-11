import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
    AGENT_CONTEXT_PATHS,
    renderAgentContextFiles,
    scanAgentDocs,
    writeAgentContextFiles,
} from "@/agent-context/generator"

const fixtureRoot = resolve("tests/fixtures/mintlify-basic")

describe("agent context generator", () => {
    it("scans frontmatter and navigation deterministically", async () => {
        const scan = await scanAgentDocs(fixtureRoot)
        expect(scan.siteName).toBe("Fixture Docs")
        expect(scan.configFile).toBe("docs.json")
        expect(scan.pages.map((page) => page.path)).toEqual([
            "guides/getting-started.mdx",
            "index.mdx",
        ])
        expect(scan.pages[0]?.title).toBe("Getting started")
    })

    it("renders predictable Cursor rules and reusable prompts", async () => {
        const scan = await scanAgentDocs(fixtureRoot)
        const first = renderAgentContextFiles(scan)
        const second = renderAgentContextFiles(scan)
        expect(first).toEqual(second)
        expect(Object.keys(first).sort()).toEqual(
            Object.values(AGENT_CONTEXT_PATHS).sort(),
        )
        expect(first[AGENT_CONTEXT_PATHS.cursorRules]).toContain(
            "# Fixture Docs documentation rules",
        )
        expect(first[AGENT_CONTEXT_PATHS.cursorRules]).toContain(
            "`guides/getting-started.mdx` — Getting started",
        )
        expect(first[AGENT_CONTEXT_PATHS.maintenancePrompt]).toContain(
            "name: maintain-margin-docs",
        )
        expect(first[AGENT_CONTEXT_PATHS.migrationReviewPrompt]).toContain(
            "Review checklist",
        )
    })

    it("writes generated files into an output root", async () => {
        const output = await mkdtemp(join(tmpdir(), "margin-agent-context-"))
        const written = await writeAgentContextFiles(fixtureRoot, output)
        expect(written).toEqual(Object.values(AGENT_CONTEXT_PATHS).sort())
        await expect(
            readFile(join(output, ".cursorrules"), "utf8"),
        ).resolves.toContain("Fixture Docs")
        await expect(
            readFile(
                join(
                    output,
                    ".agents",
                    "prompts",
                    "margin-migration-review.md",
                ),
                "utf8",
            ),
        ).resolves.toContain("Fixture overview")
    })
})
