import { describe, expect, it } from "vitest"
import {
    buildMigrationCommand,
    renderPullRequestBody,
    summarizeMigrationReport,
    validateBotBranch,
} from "@/migration-bot/report"

describe("migration pipeline invocation and review report", () => {
    it("uses the agreed external migration CLI contract", () => {
        const command = buildMigrationCommand({
            toolkitRoot: "/toolkit",
            sourceRoot: "/repo/docs",
            outputRoot: "/tmp/out",
            reportPath: "/tmp/report.json",
        })
        expect(command.command).toBe("bun")
        expect(command.cwd).toBe("/toolkit")
        expect(command.args).toEqual([
            "run",
            "migrate:mintlify",
            "--",
            "--source",
            "/repo/docs",
            "--out",
            "/tmp/out",
            "--json",
            "/tmp/report.json",
        ])
    })

    it("uses the GitBook migration CLI contract when detected", () => {
        const command = buildMigrationCommand({
            toolkitRoot: "/toolkit",
            sourceRoot: "/repo",
            outputRoot: "/tmp/out",
            reportPath: "/tmp/report.json",
            platform: "gitbook",
        })
        expect(command.args).toEqual([
            "run",
            "migrate:gitbook",
            "--",
            "--source",
            "/repo",
            "--out",
            "/tmp/out",
            "--json",
            "/tmp/report.json",
        ])
    })

    it("accepts only bot-owned margin branches", () => {
        expect(() =>
            validateBotBranch("margin/mintlify-migration"),
        ).not.toThrow()
        expect(() => validateBotBranch("main")).toThrow("Refusing")
        expect(() => validateBotBranch("users/migration")).toThrow("Refusing")
    })

    it("summarizes the versioned migration report shape", () => {
        const report = summarizeMigrationReport({
            version: 1,
            status: "passed",
            files: { copied: 2 },
            transformations: ["mint.json → docs.json"],
            config: {
                file: "docs.json",
                legacyMintJson: true,
                fields: [
                    {
                        path: "theme",
                        disposition: "adapted",
                        reason: "Mapped to Margin theme tokens.",
                    },
                ],
            },
            diagnostics: [
                {
                    code: "theme_unmapped",
                    severity: "warn",
                    message: "Theme was adapted",
                    path: "docs.json",
                },
                {
                    code: "content_suspect",
                    severity: "error",
                    message: "Unsafe MDX",
                    path: "index.mdx",
                },
            ],
            violations: [
                { path: "index.mdx", message: "Broken local link", line: 4 },
            ],
        })
        expect(report.status).toBe("passed")
        expect(report.filesWritten).toBe(2)
        expect(report.transformations).toEqual(["mint.json → docs.json"])
        expect(report.configFields).toEqual([
            "`theme` adapted: Mapped to Margin theme tokens.",
        ])
        expect(report.warnings).toEqual([
            "theme_unmapped: Theme was adapted (docs.json)",
        ])
        expect(report.errors).toEqual([
            "content_suspect: Unsafe MDX (index.mdx)",
            "Broken local link",
        ])
    })

    it("tolerates additive or legacy report fields", () => {
        const report = summarizeMigrationReport({
            warnings: [{ message: "theme was adapted" }],
            files: ["docs.json", "index.mdx"],
        })
        expect(report.warnings).toEqual(["theme was adapted"])
        expect(report.filesWritten).toBe(2)
    })

    it("renders a reviewable non-auto-merge pull request body", () => {
        const body = renderPullRequestBody({
            sourceRoot: ".",
            targetPath: "",
            migrationCommand:
                "bun run migrate:mintlify -- --source . --out out --json report.json",
            report: summarizeMigrationReport({ warnings: ["warning"] }),
            copiedFiles: ["docs.json", ".cursorrules"],
            generatedFiles: [".cursorrules"],
        })
        expect(body).toContain("does not auto-merge")
        expect(body).toContain("Migration diagnostics")
        expect(body).toContain("`.cursorrules`")
        expect(body).toContain("Review checklist")
    })

    it("labels GitBook pull request output", () => {
        const body = renderPullRequestBody({
            sourceRoot: ".",
            targetPath: "",
            migrationCommand:
                "bun run migrate:gitbook -- --source . --out out --json report.json",
            report: summarizeMigrationReport({ warnings: [] }),
            copiedFiles: ["docs.json"],
            generatedFiles: [],
            platform: "gitbook",
        })
        expect(body).toContain("## GitBook → Margin migration")
    })
})
