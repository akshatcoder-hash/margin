import { execFile } from "node:child_process"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { readDocsDir } from "../src/ingest"
import {
    migrateMintlify,
    migrationReportSchema,
    reportConfigFields,
} from "../src/migrate/mintlify"

const root = resolve(import.meta.dirname, "..")
const scratch = mkdtempSync(join(tmpdir(), "margin-migrate-test-"))

afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
})

function writeSource(name: string, files: Record<string, string>): string {
    const dir = join(scratch, name)
    for (const [path, content] of Object.entries(files)) {
        const destination = join(dir, path)
        mkdirSync(dirname(destination), { recursive: true })
        writeFileSync(destination, content, "utf8")
    }
    return dir
}

async function runCli(args: string[]) {
    try {
        const { stdout, stderr } = await promisify(execFile)(
            "bun",
            ["scripts/migrate-mintlify.ts", ...args],
            { cwd: root, env: { PATH: process.env.PATH ?? "" } },
        )
        return { code: 0, output: stdout + stderr }
    } catch (error) {
        const failed = z
            .object({
                code: z.number(),
                stdout: z.string(),
                stderr: z.string(),
            })
            .parse(error)
        return { code: failed.code, output: failed.stdout + failed.stderr }
    }
}

describe("reportConfigFields", () => {
    it("classifies supported, adapted, ignored, and extended settings", () => {
        const fields = reportConfigFields({
            theme: "aspen",
            public: true,
            integrations: {
                ga4: { measurementId: "G-ABC" },
                gtm: { tagId: "GTM-ABC" },
                unknownVendor: { key: "x" },
            },
            "x-margin": {
                tokens: { primary: "#123456" },
                unknownExtension: true,
            },
        })

        expect(fields).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    path: "theme",
                    disposition: "adapted",
                }),
                expect.objectContaining({
                    path: "public",
                    disposition: "ignored",
                }),
                expect.objectContaining({
                    path: "integrations.ga4",
                    disposition: "supported",
                }),
                expect.objectContaining({
                    path: "integrations.gtm",
                    disposition: "ignored",
                }),
                expect.objectContaining({
                    path: "integrations.unknownVendor",
                    disposition: "ignored",
                }),
                expect.objectContaining({
                    path: "x-margin",
                    disposition: "extended",
                }),
                expect.objectContaining({
                    path: "x-margin.tokens",
                    disposition: "extended",
                }),
                expect.objectContaining({
                    path: "x-margin.unknownExtension",
                    disposition: "ignored",
                }),
            ]),
        )
    })
})

describe("migrate:mintlify CLI", () => {
    it("copies the verbatim Mintlify fixture and writes a machine-readable report", async () => {
        const source = resolve(root, "tests/fixtures/mintlify-verbatim")
        const sourceConfig = readFileSync(join(source, "docs.json"), "utf8")
        const out = join(scratch, "verbatim-out")
        const reportPath = join(scratch, "verbatim-report.json")
        const result = await runCli([
            "--source",
            source,
            "--out",
            out,
            "--json",
            reportPath,
        ])

        expect(result).toMatchObject({ code: 0 })
        expect(result.output).toContain("[migrate] passed:")
        expect(existsSync(join(out, "docs.json"))).toBe(true)
        expect(existsSync(join(out, "openapi.yaml"))).toBe(true)
        expect(readFileSync(join(source, "docs.json"), "utf8")).toBe(
            sourceConfig,
        )

        const report = migrationReportSchema.parse(
            JSON.parse(readFileSync(reportPath, "utf8")),
        )
        expect(report.status).toBe("passed")
        expect(report.files.copied).toBeGreaterThan(0)
        expect(report.pages.count).toBeGreaterThan(0)
        expect(report.config.fields).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    path: "theme",
                    disposition: "adapted",
                }),
                expect.objectContaining({
                    path: "integrations.gtm",
                    disposition: "ignored",
                }),
            ]),
        )
    }, 60_000)

    it("converts legacy mint.json to docs.json and honors publish excludes", async () => {
        const source = writeSource("legacy-source", {
            "mint.json": JSON.stringify({ name: "Legacy" }),
            "index.mdx": "# Legacy\n",
            ".mintignore": "ignored.mdx\ndocs.json\n",
            "ignored.mdx": "# Ignored\n",
        })
        const out = join(scratch, "legacy-out")

        const report = await migrateMintlify({ source, out })

        expect(report.status).toBe("passed")
        expect(report.transformations).toEqual(["mint.json → docs.json"])
        expect(existsSync(join(out, "docs.json"))).toBe(true)
        expect(existsSync(join(out, "mint.json"))).toBe(false)
        expect(existsSync(join(out, "ignored.mdx"))).toBe(false)
        expect(existsSync(join(out, ".mintignore"))).toBe(false)
        const migratedSnapshot = await readDocsDir(out)
        expect(
            migratedSnapshot.files.some((file) => file.path === "docs.json"),
        ).toBe(true)
    }, 60_000)

    it("fails closed for unsafe content before writing output", async () => {
        const source = writeSource("unsafe-source", {
            "index.mdx": "# Bad\n\n<script>alert(1)</script>\n",
        })
        const out = join(scratch, "unsafe-out")

        const report = await migrateMintlify({ source, out })

        expect(report.status).toBe("failed")
        expect(report.violations).toEqual([
            expect.objectContaining({ path: "index.mdx" }),
        ])
        expect(existsSync(out)).toBe(false)
    }, 60_000)

    it("refuses to replace a non-empty output directory without force", async () => {
        const source = writeSource("occupied-source", {
            "index.mdx": "# Occupied\n",
        })
        const out = join(scratch, "occupied-out")
        mkdirSync(out, { recursive: true })
        writeFileSync(join(out, "keep.txt"), "keep", "utf8")

        await expect(migrateMintlify({ source, out })).rejects.toThrow(
            /output directory is not empty/,
        )
        expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("keep")
    }, 60_000)

    it("rejects a symlinked source inside a forced output without deleting it", async () => {
        const out = join(scratch, "symlink-out")
        const realSource = join(out, "real-source")
        mkdirSync(realSource, { recursive: true })
        writeFileSync(join(realSource, "index.mdx"), "# Real\n", "utf8")
        const linkedSource = join(scratch, "symlinked-source")
        symlinkSync(realSource, linkedSource, "dir")

        await expect(
            migrateMintlify({ source: linkedSource, out, force: true }),
        ).rejects.toThrow(/must not contain one another/)
        expect(readFileSync(join(realSource, "index.mdx"), "utf8")).toBe(
            "# Real\n",
        )
    }, 60_000)

    it("rejects report paths inside the source or output trees", async () => {
        const source = writeSource("report-path-source", {
            "index.mdx": "# Report path\n",
        })
        const out = join(scratch, "report-path-out")

        await expect(
            migrateMintlify({
                source,
                out,
                reportPath: join(source, "report.json"),
            }),
        ).rejects.toThrow(/outside the source and output/)
        await expect(
            migrateMintlify({
                source,
                out,
                reportPath: join(out, "report.json"),
            }),
        ).rejects.toThrow(/outside the source and output/)
    }, 60_000)
})
