import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
    inspectMintlifySource,
    locateMigrationSource,
    locateMintlifySource,
} from "@/migration-bot/detect"

const fixtureRoot = resolve("tests/fixtures/mintlify-basic")

describe("Mintlify source detection", () => {
    it("detects docs.json, compatible keys, and pages", async () => {
        const source = await inspectMintlifySource(fixtureRoot)
        expect(source?.configFile).toBe("docs.json")
        expect(source?.pageCount).toBe(2)
        expect(source?.reasons.join("\n")).toContain("navigation")
    })

    it("auto-detects exactly one first-level docs tree", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-detect-"))
        await mkdir(join(repo, "guides"), { recursive: true })
        await writeFile(
            join(repo, "mint.json"),
            JSON.stringify({ name: "Legacy" }),
        )
        await writeFile(join(repo, "index.mdx"), "# Home\n")
        const source = await locateMintlifySource({ repositoryRoot: repo })
        expect(source.configFile).toBe("mint.json")
    })

    it("reports an explicit missing source without guessing", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-detect-"))
        await expect(
            locateMintlifySource({
                repositoryRoot: repo,
                sourcePath: "missing",
            }),
        ).rejects.toThrow("No Mintlify configuration")
    })

    it("refuses ambiguous first-level sources", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-detect-"))
        for (const directory of ["a", "b"]) {
            await mkdir(join(repo, directory), { recursive: true })
            await writeFile(
                join(repo, directory, "docs.json"),
                JSON.stringify({ name: directory }),
            )
            await writeFile(join(repo, directory, "index.mdx"), "# Home\n")
        }
        await expect(
            locateMintlifySource({ repositoryRoot: repo }),
        ).rejects.toThrow("Multiple possible Mintlify documentation roots")
    })
})

describe("cross-platform migration source detection", () => {
    it("detects a configured GitBook content root while preserving the conversion root", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-detect-gitbook-"))
        await mkdir(join(repo, "docs"), { recursive: true })
        await writeFile(
            join(repo, ".gitbook.yaml"),
            "root: ./docs\nstructure:\n  readme: README.md\n  summary: SUMMARY.md\n",
        )
        await writeFile(join(repo, "docs", "README.md"), "# Home\n")
        await writeFile(
            join(repo, "docs", "SUMMARY.md"),
            "* [Home](README.md)\n* [Guide](guide.md)\n",
        )
        await writeFile(join(repo, "docs", "guide.md"), "# Guide\n")

        const source = await locateMigrationSource({ repositoryRoot: repo })
        expect(source.platform).toBe("gitbook")
        expect(source.migrationRoot).toBe(repo)
        expect(source.contentRoot).toBe(join(repo, "docs"))
    })

    it("prefers Mintlify when both platform configs share one root", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-detect-both-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Docs" }),
        )
        await writeFile(join(repo, "SUMMARY.md"), "* [Home](index.md)\n")
        await writeFile(join(repo, "index.md"), "# Home\n")

        const source = await locateMigrationSource({ repositoryRoot: repo })
        expect(source.platform).toBe("mintlify")
    })
})
