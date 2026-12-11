import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
    assertSafeOverlayPath,
    copyMigrationOverlay,
    normalizeTargetPath,
} from "@/migration-bot/overlay"

describe("migration overlay", () => {
    it("copies emitted files non-destructively", async () => {
        const output = await mkdtemp(join(tmpdir(), "margin-output-"))
        const repo = await mkdtemp(join(tmpdir(), "margin-repo-"))
        await mkdir(join(output, "guides"), { recursive: true })
        await mkdir(join(repo, "existing"), { recursive: true })
        await writeFile(join(output, "docs.json"), "{}\n")
        await writeFile(join(output, "guides", "start.mdx"), "# Start\n")
        await writeFile(join(repo, "existing", "keep.mdx"), "# Keep\n")

        const copied = await copyMigrationOverlay({
            outputRoot: output,
            repositoryRoot: repo,
        })

        expect(copied).toEqual(["docs.json", "guides/start.mdx"])
        await expect(readFile(join(repo, "docs.json"), "utf8")).resolves.toBe(
            "{}\n",
        )
        await expect(
            readFile(join(repo, "existing", "keep.mdx"), "utf8"),
        ).resolves.toBe("# Keep\n")
    })

    it("copies into a normalized nested target", async () => {
        expect(normalizeTargetPath("./docs/")).toBe("docs")
        expect(() => normalizeTargetPath("../docs")).toThrow(
            "not inside the repository",
        )
    })

    it("rejects paths that could escape or expose sensitive files", () => {
        for (const path of [
            "../outside.mdx",
            "/absolute.mdx",
            ".git/config",
            "node_modules/pkg/index.js",
            ".env",
            "secrets/.env.local",
        ])
            expect(() => assertSafeOverlayPath(path)).toThrow("not safe")
    })

    it("refuses destination symlinks instead of writing through them", async () => {
        const output = await mkdtemp(join(tmpdir(), "margin-output-"))
        const repo = await mkdtemp(join(tmpdir(), "margin-repo-"))
        const outside = await mkdtemp(join(tmpdir(), "margin-outside-"))
        await writeFile(join(output, "docs.json"), "{}\n")
        await writeFile(join(outside, "docs.json"), "original\n")
        await symlink(join(outside, "docs.json"), join(repo, "docs.json"))

        await expect(
            copyMigrationOverlay({ outputRoot: output, repositoryRoot: repo }),
        ).rejects.toThrow("not a regular file")
        await expect(
            readFile(join(outside, "docs.json"), "utf8"),
        ).resolves.toBe("original\n")
    })

    it("refuses destination directory symlinks that escape the repository", async () => {
        const output = await mkdtemp(join(tmpdir(), "margin-output-"))
        const repo = await mkdtemp(join(tmpdir(), "margin-repo-"))
        const outside = await mkdtemp(join(tmpdir(), "margin-outside-"))
        await mkdir(join(output, "guides"), { recursive: true })
        await writeFile(join(output, "guides", "start.mdx"), "# Start\n")
        await symlink(outside, join(repo, "guides"))

        await expect(
            copyMigrationOverlay({ outputRoot: output, repositoryRoot: repo }),
        ).rejects.toThrow("contains a symbolic link")
        await expect(
            readFile(join(outside, "start.mdx"), "utf8"),
        ).rejects.toThrow()
    })

    it("refuses in-repository destination directory symlinks", async () => {
        const output = await mkdtemp(join(tmpdir(), "margin-output-"))
        const repo = await mkdtemp(join(tmpdir(), "margin-repo-"))
        await mkdir(join(output, "guides"), { recursive: true })
        await mkdir(join(repo, "real-guides"), { recursive: true })
        await writeFile(join(output, "guides", "start.mdx"), "# Start\n")
        await symlink(join(repo, "real-guides"), join(repo, "guides"))

        await expect(
            copyMigrationOverlay({ outputRoot: output, repositoryRoot: repo }),
        ).rejects.toThrow("contains a symbolic link")
        await expect(
            readFile(join(repo, "real-guides", "start.mdx"), "utf8"),
        ).rejects.toThrow()
    })
})
