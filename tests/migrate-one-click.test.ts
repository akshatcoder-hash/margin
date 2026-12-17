import { describe, expect, it } from "vitest"
import {
    badgeSnippets,
    buildMigrationPreview,
    fixtureMigrationPreview,
    MIGRATION_WORKFLOW_FILE,
    parseGitHubRepoInput,
} from "@/lib/migrate-one-click"

const entries = [
    { path: "docs.json", type: "blob", size: 300 },
    { path: "index.mdx", type: "blob", size: 1200 },
    { path: "guide.mdx", type: "blob", size: 12_000 },
    { path: "logo.svg", type: "blob", size: 900 },
    {
        path: `.github/workflows/${MIGRATION_WORKFLOW_FILE}`,
        type: "blob",
        size: 1200,
    },
]

describe("parseGitHubRepoInput", () => {
    it("accepts owner/repo and GitHub URLs", () => {
        expect(parseGitHubRepoInput("acme/docs")).toEqual({
            owner: "acme",
            repo: "docs",
        })
        expect(
            parseGitHubRepoInput("https://github.com/acme/docs/tree/main"),
        ).toEqual({ owner: "acme", repo: "docs" })
        expect(
            parseGitHubRepoInput("https://github.com/acme/docs.git"),
        ).toEqual({ owner: "acme", repo: "docs" })
    })

    it("rejects non-GitHub and incomplete input", () => {
        expect(parseGitHubRepoInput("https://example.com/acme/docs")).toBeNull()
        expect(parseGitHubRepoInput("acme")).toBeNull()
        expect(parseGitHubRepoInput("acme/evil repo")).toBeNull()
    })
})

describe("buildMigrationPreview", () => {
    it("summarizes the detected root, workflow, files, and dispatch contract", () => {
        const preview = buildMigrationPreview({
            ref: { owner: "acme", repo: "docs" },
            defaultBranch: "main",
            entries,
            config: {
                description: "Acme documentation",
                navigation: { groups: [] },
            },
        })

        expect(preview.source.path).toBe("")
        expect(preview.source.configFile).toBe("docs.json")
        expect(preview.migration.files).toEqual({
            pages: 2,
            assets: 1,
            totalBytes: 13_200,
        })
        expect(preview.workflow.installed).toBe(true)
        expect(preview.workflow.manualUrl).toBe(
            `https://github.com/acme/docs/actions/workflows/${MIGRATION_WORKFLOW_FILE}`,
        )
        expect(preview.workflow.dispatchInputs).toEqual({
            "source-path": "",
            "target-path": "",
            "base-branch": "",
        })
        expect(preview.audit.tokenEstimateExact).toBe(false)
        expect(
            preview.audit.findings.some(
                (finding) => finding.code === "large_page",
            ),
        ).toBe(true)
    })

    it("detects a first-level legacy mint.json docs root", () => {
        const preview = buildMigrationPreview({
            ref: { owner: "acme", repo: "docs" },
            defaultBranch: "main",
            entries: [
                { path: "docs/mint.json", type: "blob", size: 200 },
                { path: "docs/index.mdx", type: "blob", size: 1000 },
            ],
            config: { name: "Acme" },
        })

        expect(preview.source.path).toBe("docs")
        expect(preview.source.legacyMintJson).toBe(true)
        expect(
            preview.migration.transformations.some((step) =>
                step.includes("mint.json"),
            ),
        ).toBe(true)
    })

    it("marks multiple first-level docs roots ambiguous", () => {
        const preview = buildMigrationPreview({
            ref: { owner: "acme", repo: "docs" },
            defaultBranch: "main",
            entries: [
                { path: "docs/docs.json", type: "blob", size: 100 },
                { path: "website/docs.json", type: "blob", size: 100 },
            ],
            config: {},
        })

        expect(preview.source.ambiguous).toBe(true)
        expect(
            preview.audit.findings.some(
                (finding) => finding.code === "source_ambiguous",
            ),
        ).toBe(true)
    })

    it("detects Docusaurus and previews the Docusaurus migration command", () => {
        const preview = buildMigrationPreview({
            ref: { owner: "acme", repo: "docs" },
            defaultBranch: "main",
            entries: [
                { path: "docusaurus.config.js", type: "blob", size: 500 },
                { path: "docs/index.md", type: "blob", size: 1000 },
                { path: "static/img/logo.png", type: "blob", size: 500 },
                { path: "src/unrelated.md", type: "blob", size: 1000 },
            ],
            config: { title: "Acme", tagline: "Acme docs" },
        })

        expect(preview.source.platform).toBe("docusaurus")
        expect(preview.source.configFile).toBe("docusaurus.config.js")
        expect(preview.migration.command).toContain("migrate:docusaurus")
        expect(preview.migration.files.pages).toBe(1)
        expect(preview.migration.files.assets).toBe(1)
        expect(
            preview.migration.transformations.some((step) =>
                step.includes("admonitions"),
            ),
        ).toBe(true)
    })
})

describe("badge snippets and fixture", () => {
    it("emits repository deep links", () => {
        const snippets = badgeSnippets("https://margin.example", {
            owner: "acme",
            repo: "docs",
        })
        expect(snippets.targetUrl).toBe(
            "https://margin.example/migrate?repo=acme%2Fdocs",
        )
        expect(snippets.markdown).toContain("/api/migrate/badge.svg")
        expect(snippets.html).toContain('alt="Migrate to Margin"')
    })

    it("keeps the fixture visibly marked as fixture data", () => {
        const fixture = fixtureMigrationPreview()
        expect(fixture.fixture).toBe(true)
        expect(fixture.repo.url).toBeNull()
        expect(fixture.repo.owner).toBe("fixture-owner")
    })
})
