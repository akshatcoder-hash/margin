import { spawn } from "node:child_process"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { auditDocsTree } from "../src/audit/index.ts"

const root = resolve(import.meta.dirname, "..")
const fixture = (name: string) => resolve(root, "tests/audit-fixtures", name)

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
})

function runCli(args: readonly string[]): Promise<{
    code: number | null
    stdout: string
    stderr: string
}> {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(
            process.execPath,
            [resolve(root, "bin/margin.ts"), ...args],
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
