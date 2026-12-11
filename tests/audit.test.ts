import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { auditDocsTree } from "../src/audit/index.ts"

const root = resolve(import.meta.dirname, "..")
const fixture = (name: string) => resolve(root, "tests/audit-fixtures", name)

async function writeDocsFile(
    dir: string,
    path: string,
    contents: string,
): Promise<void> {
    const fullPath = join(dir, path)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, contents, "utf8")
}

async function writeMinimalDocsTree(
    dir: string,
    config: Record<string, unknown>,
): Promise<void> {
    await writeDocsFile(dir, "docs.json", JSON.stringify(config))
    await writeDocsFile(
        dir,
        "index.mdx",
        "---\ntitle: Local\ndescription: Local audit fixture documentation.\n---\n\n# Local\n",
    )
}

function rules(report: Awaited<ReturnType<typeof auditDocsTree>>): string[] {
    return report.findings.map((item) => item.rule)
}

describe("margin audit engine", () => {
    it("scores a complete small docs tree without findings", async () => {
        const report = await auditDocsTree(fixture("good"))

        expect(report.score).toBe(100)
        expect(report.dimensions).toEqual({
            "token-efficiency": 100,
            "agent-readability": 100,
            metadata: 100,
        })
        expect(report.findings).toEqual([])
        expect(report.config).toMatchObject({
            status: "parsed",
            format: "docs.json",
            score: 100,
        })
    })

    it("reports metadata gaps, verbosity, duplication, and structure problems", async () => {
        const report = await auditDocsTree(fixture("bad"))
        const found = new Set(rules(report))

        expect(report.score).toBeLessThan(100)
        expect(report.summary.errors).toBeGreaterThan(0)
        for (const rule of [
            "missing-site-name",
            "weak-site-description",
            "navigation-page-missing",
            "missing-agent-instructions",
            "frontmatter-invalid",
            "missing-description",
            "multiple-h1",
            "heading-level-skip",
            "unlabeled-code-block",
            "image-alt-missing",
            "non-descriptive-link",
            "filler-language",
            "repeated-content",
            "duplicate-paragraph",
        ])
            expect(found).toContain(rule)
        expect(report.findings.every((item) => item.rationale !== "")).toBe(
            true,
        )
        expect(
            report.findings.every((item) => item.recommendation !== ""),
        ).toBe(true)
    })

    it("uses a companion agent rendition and does not audit it as another page", async () => {
        const report = await auditDocsTree(fixture("edge"))
        const page = report.files.find((file) => file.path === "index.mdx")

        expect(
            report.files.some((file) => file.path === "index.agent.md"),
        ).toBe(false)
        expect(page?.agentRendition).toBe("index.agent.md")
        expect(rules(report)).toContain("unlabeled-code-block")
    })

    it("does not require configuration or page metadata in reusable snippets", async () => {
        const report = await auditDocsTree(fixture("edge"))
        const snippet = report.files.find(
            (file) => file.path === "snippets/shared.mdx",
        )

        expect(report.config.status).toBe("absent")
        expect(snippet?.findings).toEqual([])
        expect(report.files.some((file) => file.path === "ignored.mdx")).toBe(
            false,
        )
        expect(rules(report)).not.toContain("missing-title")
        expect(rules(report)).toContain("meta-json-invalid")
    })

    it("applies the configured large-page estimate budget", async () => {
        const report = await auditDocsTree(fixture("good"), {
            largePageTokens: 100,
        })

        expect(rules(report)).toContain("large-page")
        expect(report.scoring.tokenEstimate).toContain(
            "not a tokenizer-specific count",
        )
    })

    it("is deterministic for the same tree", async () => {
        const first = await auditDocsTree(fixture("bad"))
        const second = await auditDocsTree(fixture("bad"))

        expect(second).toEqual(first)
    })

    it("marks malformed docs.json as an invalid config without network access", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-"))
        await writeFile(join(dir, "docs.json"), "{not json", "utf8")
        await writeFile(
            join(dir, "index.mdx"),
            "---\ntitle: Local\ndescription: Check malformed configuration handling locally.\n---\n\n# Local\n",
            "utf8",
        )

        const report = await auditDocsTree(dir)

        expect(report.config.status).toBe("invalid")
        expect(rules(report)).toContain("config-invalid-json")
    })

    it("reads legacy mint.json when docs.json is absent", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-"))
        await writeFile(
            join(dir, "mint.json"),
            JSON.stringify({
                name: "Legacy Docs",
                description:
                    "Legacy Mintlify documentation for local audit coverage.",
                navigation: [{ group: "Start", pages: ["index"] }],
            }),
            "utf8",
        )
        await writeFile(
            join(dir, "index.mdx"),
            "---\ntitle: Legacy\ndescription: Check legacy Mintlify configuration handling locally.\n---\n\n# Legacy\n",
            "utf8",
        )

        const report = await auditDocsTree(dir)

        expect(report.config).toMatchObject({
            status: "parsed",
            format: "mint.json",
        })
        expect(rules(report)).toContain("legacy-mint-config")
    })
    it("audits local href entries in navigation page lists", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-href-"))
        await writeMinimalDocsTree(dir, {
            name: "Href Docs",
            description: "Local href navigation fixture documentation.",
            navigation: [
                {
                    group: "Start",
                    pages: ["index", { href: "missing-guide" }],
                },
            ],
        })

        const report = await auditDocsTree(dir)

        expect(rules(report)).toContain("navigation-page-missing")
        expect(
            report.findings.find(
                (item) => item.rule === "navigation-page-missing",
            )?.message,
        ).toContain("missing-guide")
    })

    it("does not auto-load a configuration excluded by root ignore files", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-ignore-config-"))
        await writeDocsFile(dir, ".mintignore", "docs.json\n")
        await writeDocsFile(dir, "docs.json", "{not json")
        await writeDocsFile(
            dir,
            "index.mdx",
            "---\ntitle: Local\ndescription: Local ignored configuration fixture.\n---\n\n# Local\n",
        )

        const report = await auditDocsTree(dir)

        expect(report.config.status).toBe("absent")
        expect(rules(report)).not.toContain("config-invalid-json")
    })

    it("rejects folder metadata fields with invalid types", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-meta-"))
        await writeDocsFile(
            dir,
            "meta.json",
            JSON.stringify({ pages: "index" }),
        )
        await writeDocsFile(
            dir,
            "index.mdx",
            "---\ntitle: Local\ndescription: Local metadata fixture documentation.\n---\n\n# Local\n",
        )

        const report = await auditDocsTree(dir)
        const invalid = report.findings.find(
            (item) => item.rule === "meta-json-invalid",
        )

        expect(invalid?.message).toContain("pages must be an array of strings")
    })

    it("normalizes trailing slashes in navigation page references", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-slash-"))
        await writeMinimalDocsTree(dir, {
            name: "Slash Docs",
            description: "Trailing slash navigation fixture documentation.",
            navigation: [{ group: "Start", pages: ["/guides/"] }],
        })
        await writeDocsFile(
            dir,
            "guides/index.mdx",
            "---\ntitle: Guide\ndescription: Local trailing slash fixture page.\n---\n\n# Guide\n",
        )

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("accepts empty frontmatter fences", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-empty-frontmatter-"),
        )
        await writeDocsFile(
            dir,
            "index.mdx",
            "---\n---\n\n# Empty frontmatter\n\nA concise page.\n",
        )

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("frontmatter-invalid")
    })

    it("resolves object-form OpenAPI contexts and generated endpoint paths", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-object-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "OpenAPI Docs",
            description: "Object OpenAPI navigation fixture documentation.",
            navigation: [
                {
                    group: "API",
                    openapi: {
                        source: "specs/public.yml",
                        directory: "reference/public",
                    },
                    pages: [
                        "index",
                        "GET /users",
                        { href: "reference/public/list-users" },
                    ],
                },
            ],
        })
        await writeDocsFile(dir, "specs/public.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("registers api.openapi sources for navigation contexts", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-api-openapi-"))
        await writeMinimalDocsTree(dir, {
            name: "API Docs",
            description: "API OpenAPI registration fixture documentation.",
            api: { openapi: "specs/internal.yml" },
            navigation: [
                {
                    group: "API",
                    openapi: "specs/internal.yml",
                    pages: ["index", "GET /internal"],
                },
            ],
        })
        await writeDocsFile(dir, "specs/internal.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("does not treat OpenAPI ids or filenames as generated folders", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-openapi-alias-"))
        await writeMinimalDocsTree(dir, {
            name: "OpenAPI Alias Docs",
            description: "OpenAPI alias navigation fixture documentation.",
            openapi: [
                {
                    id: "public",
                    spec: "specs/public.yml",
                    path: "reference/public",
                },
            ],
            navigation: [{ group: "Start", pages: ["index", "public"] }],
        })
        await writeDocsFile(dir, "specs/public.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)
        const missing = report.findings.find(
            (item) => item.rule === "navigation-page-missing",
        )

        expect(missing?.message).toContain("public")
    })

    it("does not inherit a parent OpenAPI context over a broken child override", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-override-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "OpenAPI Override Docs",
            description: "OpenAPI override navigation fixture documentation.",
            navigation: [
                {
                    tab: "API",
                    openapi: "specs/public.yml",
                    groups: [
                        {
                            group: "Broken",
                            openapi: "missing.yml",
                            pages: ["GET /users"],
                        },
                    ],
                },
            ],
        })
        await writeDocsFile(dir, "specs/public.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)
        const missing = report.findings.find(
            (item) => item.rule === "navigation-page-missing",
        )

        expect(missing?.message).toContain("GET /users")
    })

    it("uses the configured api.openapi directory before inferred nav folders", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-directory-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "OpenAPI Directory Docs",
            description: "Configured OpenAPI directory fixture documentation.",
            api: {
                openapi: {
                    source: "specs/public.yml",
                    directory: "reference/public",
                },
            },
            navigation: [
                {
                    group: "API",
                    openapi: "specs/public.yml",
                    pages: [
                        "index",
                        "GET /users",
                        { href: "reference/public/list-users" },
                    ],
                },
            ],
        })
        await writeDocsFile(dir, "specs/public.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("disambiguates same-named OpenAPI specs in different folders", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-same-name-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "OpenAPI Collision Docs",
            description: "Same-named OpenAPI specs fixture documentation.",
            navigation: [
                {
                    group: "V1",
                    openapi: {
                        source: "v1/openapi.yaml",
                        directory: "reference/v1",
                    },
                    pages: ["GET /one"],
                },
                {
                    group: "V2",
                    openapi: "v2/openapi.yaml",
                    pages: ["GET /two"],
                },
            ],
        })
        await writeDocsFile(dir, "v1/openapi.yaml", "openapi: 3.0.3\n")
        await writeDocsFile(dir, "v2/openapi.yaml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("keeps only the first duplicate convention-discovered OpenAPI spec", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-conventions-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "OpenAPI Convention Docs",
            description: "OpenAPI convention collision fixture documentation.",
            navigation: [
                {
                    group: "Start",
                    pages: ["index", { href: "api-reference/list-users" }],
                },
            ],
        })
        await writeDocsFile(dir, "v1/openapi.yaml", "openapi: 3.0.3\n")
        await writeDocsFile(dir, "v2/openapi.yaml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("does not collide shorthand openapi IDs with an explicit api ID", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-shorthand-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "OpenAPI Shorthand Docs",
            description:
                "OpenAPI shorthand registration fixture documentation.",
            openapi: [
                "openapi.yaml",
                {
                    id: "api",
                    spec: "specs/public.yml",
                    path: "reference/public",
                },
            ],
            navigation: [
                {
                    group: "Start",
                    pages: ["index", { href: "reference/public/list-users" }],
                },
            ],
        })
        await writeDocsFile(dir, "openapi.yaml", "openapi: 3.0.3\n")
        await writeDocsFile(dir, "specs/public.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("uses the explicitly selected mint.json for OpenAPI discovery", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-config-selection-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "Docs Config",
            description: "docs.json OpenAPI selection fixture documentation.",
            navigation: { groups: [{ group: "Start", pages: ["index"] }] },
        })
        await writeDocsFile(
            dir,
            "mint.json",
            JSON.stringify({
                name: "Mint Config",
                description:
                    "mint.json OpenAPI selection fixture documentation.",
                navigation: {
                    groups: [
                        {
                            group: "API",
                            openapi: "specs/public.yml",
                            pages: ["GET /users"],
                        },
                    ],
                },
            }),
        )
        await writeDocsFile(dir, "specs/public.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir, { configPath: "mint.json" })

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("discovers OpenAPI contexts in array-form legacy navigation", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-legacy-nav-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "Legacy Navigation Docs",
            description: "Legacy array navigation fixture documentation.",
            navigation: [
                {
                    group: "API",
                    openapi: "specs/public.yml",
                    pages: ["GET /users"],
                },
            ],
        })
        await writeDocsFile(dir, "specs/public.yml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)

        expect(rules(report)).not.toContain("navigation-page-missing")
    })

    it("uses meta.json version markers for conventional OpenAPI folders", async () => {
        const dir = await mkdtemp(
            join(tmpdir(), "margin-audit-openapi-version-meta-"),
        )
        await writeMinimalDocsTree(dir, {
            name: "Versioned OpenAPI Docs",
            description: "Versioned OpenAPI metadata fixture documentation.",
            navigation: [
                {
                    group: "Start",
                    pages: ["index", { href: "api-reference/list-users" }],
                },
            ],
        })
        await writeDocsFile(
            dir,
            "v1/meta.json",
            JSON.stringify({ "x-margin-version": "v1" }),
        )
        await writeDocsFile(
            dir,
            "v2/meta.json",
            JSON.stringify({ "x-margin-version": "v2" }),
        )
        await writeDocsFile(dir, "v1/openapi.yaml", "openapi: 3.0.3\n")
        await writeDocsFile(dir, "v2/openapi.yaml", "openapi: 3.0.3\n")

        const report = await auditDocsTree(dir)
        const missing = report.findings.find(
            (item) => item.rule === "navigation-page-missing",
        )

        expect(missing?.message).toContain("api-reference/list-users")
    })
})

function runCli(args: readonly string[]): Promise<{
    code: number | null
    stdout: string
    stderr: string
}> {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(
            process.execPath,
            [resolve(root, "bin/margin.js"), ...args],
            { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
        )
        const stdout: Buffer[] = []
        const stderr: Buffer[] = []
        child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
        child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
        child.once("error", reject)
        child.once("close", (code) =>
            resolvePromise({
                code,
                stdout: Buffer.concat(stdout).toString("utf8"),
                stderr: Buffer.concat(stderr).toString("utf8"),
            }),
        )
    })
}

describe("margin audit CLI", () => {
    it("prints machine-readable JSON with a passing gate", async () => {
        const result = await runCli([
            "audit",
            fixture("good"),
            "--format",
            "json",
            "--config",
            "docs.json",
        ])

        expect(result.code).toBe(0)
        expect(result.stderr).toBe("")
        const report = JSON.parse(result.stdout)
        expect(report.tool).toBe("margin-audit")
        expect(report.score).toBe(100)
        expect(report.gate).toMatchObject({ passed: true, failUnder: 0 })
    })

    it("exits 1 when the score is below --fail-under", async () => {
        const result = await runCli([
            "audit",
            fixture("bad"),
            "--format",
            "json",
            "--fail-under",
            "99",
        ])

        expect(result.code).toBe(1)
        const report = JSON.parse(result.stdout)
        expect(report.gate.passed).toBe(false)
        expect(report.gate.reasons[0]).toContain("--fail-under 99")
    })

    it("exits 1 in strict mode when warnings exist", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-strict-"))
        await writeFile(
            join(dir, "docs.json"),
            JSON.stringify({
                name: "Strict Docs",
                description:
                    "Strict-mode fixture documentation for local audit coverage.",
                navigation: [{ group: "Start", pages: ["index"] }],
            }),
            "utf8",
        )
        await writeFile(
            join(dir, "index.mdx"),
            "---\ntitle: Strict\n---\n\n# Strict\n\nA concise page.\n",
            "utf8",
        )

        const reportOnly = await runCli(["audit", dir, "--format", "json"])
        const strict = await runCli([
            "audit",
            dir,
            "--strict",
            "--format",
            "json",
        ])

        expect(reportOnly.code).toBe(0)
        expect(strict.code).toBe(1)
        expect(JSON.parse(strict.stdout).gate.reasons.join(" ")).toContain(
            "--strict",
        )
    })

    it("passes strict mode with generated OpenAPI operation navigation", async () => {
        const result = await runCli([
            "audit",
            fixture("good"),
            "--strict",
            "--format",
            "json",
        ])

        expect(result.code).toBe(0)
        expect(JSON.parse(result.stdout).gate.passed).toBe(true)
    })

    it("escapes terminal control characters in human output", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-control-"))
        await writeMinimalDocsTree(dir, {
            name: "Control Docs",
            description: "Terminal control fixture documentation.",
            navigation: [
                {
                    group: "Start",
                    pages: ["index", "missing\u001b[2Kpage"],
                },
            ],
        })

        const result = await runCli(["audit", dir])

        expect(result.code).toBe(1)
        expect(result.stdout).not.toContain("\u001b")
        expect(result.stdout).toContain("\\u001b")
    })

    it("writes machine-readable output to --output", async () => {
        const dir = await mkdtemp(join(tmpdir(), "margin-audit-report-"))
        const outputPath = join(dir, "report.json")
        const result = await runCli([
            "audit",
            fixture("good"),
            "--format",
            "json",
            "--output",
            outputPath,
        ])

        expect(result.code).toBe(0)
        expect(result.stdout).toContain("Wrote audit report")
        expect(JSON.parse(await readFile(outputPath, "utf8")).score).toBe(100)
    })

    it("exits 2 for an unreadable or empty docs directory", async () => {
        const missing = await runCli(["audit", fixture("does-not-exist")])
        const emptyDir = await mkdtemp(join(tmpdir(), "margin-audit-empty-"))
        const empty = await runCli(["audit", emptyDir])

        expect(missing.code).toBe(2)
        expect(missing.stderr).toContain("margin audit:")
        expect(empty.code).toBe(2)
        expect(empty.stderr).toContain("no Markdown or MDX pages")
    })

    it("prints grouped human-readable findings", async () => {
        const result = await runCli(["audit", fixture("bad")])

        expect(result.code).toBe(1)
        expect(result.stdout).toContain("Margin audit")
        expect(result.stdout).toContain("navigation-page-missing")
        expect(result.stdout).toContain("why:")
        expect(result.stdout).toContain("fix:")
    })
})
