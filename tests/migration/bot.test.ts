import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
    type ExecCommand,
    type ExecResult,
    runMigrationBot,
} from "@/migration-bot/bot"

function result(partial: Partial<ExecResult>): ExecResult {
    return { code: 0, stdout: "", stderr: "", ...partial }
}

function fakeExec(
    calls: string[],
    options: {
        existingRemoteBranch?: boolean
        existingPr?: boolean
        conflictingPr?: boolean
        cachedDiffCode?: number
        ignoredOutput?: string
        forkPr?: boolean
        extraOutputFile?: string
    } = {},
): ExecCommand {
    return async ({ command, args }) => {
        calls.push([command, ...args].join(" "))
        if (command === "git") {
            if (args[0] === "diff")
                return result({ code: options.cachedDiffCode ?? 1 })
            if (args[0] === "check-ignore") {
                if (args.some((arg) => arg.startsWith(":")))
                    return result({
                        code: 128,
                        stderr: "fatal: Invalid pathspec magic",
                    })
                return result({
                    code: options.ignoredOutput ? 0 : 1,
                    stdout: options.ignoredOutput ?? "",
                })
            }
            if (args[0] === "ls-remote")
                return result({
                    stdout: options.existingRemoteBranch
                        ? "0123456789abcdef\trefs/heads/margin/mintlify-migration\n"
                        : "",
                })
            return result({})
        }
        if (command === "gh") {
            if (args[0] === "repo" && args[1] === "view")
                return result({ stdout: "example-owner\n" })
            if (args[0] === "pr" && args[1] === "list")
                return result({
                    stdout: options.existingPr
                        ? JSON.stringify([
                              {
                                  number: 42,
                                  url: "https://github.com/example/repo/pull/42",
                                  baseRefName: options.conflictingPr
                                      ? "release"
                                      : "main",
                                  headRefName: "margin/mintlify-migration",
                                  headRepositoryOwner: {
                                      login: options.forkPr
                                          ? "fork-owner"
                                          : "example-owner",
                                  },
                              },
                          ])
                        : "[]",
                })
            if (args[0] === "pr" && args[1] === "create")
                return result({
                    stdout: "https://github.com/example/repo/pull/42\n",
                })
            return result({})
        }
        if (command === "bun") {
            const output = args[args.indexOf("--out") + 1]
            const reportPath = args[args.indexOf("--json") + 1]
            if (!output || !reportPath) return result({ code: 1 })
            await mkdir(join(output, "guides"), { recursive: true })
            await writeFile(
                join(output, "docs.json"),
                JSON.stringify({ name: "Fake Docs" }),
            )
            await writeFile(
                join(output, "guides", "start.mdx"),
                "---\ntitle: Start\n---\n\n# Start\n",
            )
            if (options.extraOutputFile)
                await writeFile(
                    join(output, options.extraOutputFile),
                    "extra output\n",
                )
            await writeFile(
                reportPath,
                JSON.stringify({
                    files: ["docs.json", "guides/start.mdx"],
                    warnings: [],
                }),
            )
            return result({})
        }
        return result({ code: 127, stderr: `unexpected command ${command}` })
    }
}

describe("migration bot orchestration", () => {
    it("invokes the external pipeline, overlays output, and upserts a PR", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-repo-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Fake Docs", navigation: {} }),
        )
        await writeFile(join(repo, "index.mdx"), "# Old\n")
        const calls: string[] = []

        const migration = await runMigrationBot({
            repositoryRoot: repo,
            toolkitRoot: "/toolkit",
            targetPath: ".",
            branch: "margin/mintlify-migration",
            baseBranch: "main",
            createPr: true,
            generateAgentContext: true,
            exec: fakeExec(calls),
        })

        expect(migration.status).toBe("pr-created")
        expect(migration.prUrl).toBe("https://github.com/example/repo/pull/42")
        expect(migration.prNumber).toBe(42)
        const migrationCall = calls.find((call) =>
            call.startsWith("bun run migrate:mintlify"),
        )
        expect(migrationCall).toContain(`--source ${repo}`)
        expect(migrationCall).toContain(" --out ")
        expect(migrationCall).toContain(" --json ")
        expect(
            calls.some((call) =>
                call.includes("gh pr list --head margin/mintlify-migration"),
            ),
        ).toBe(true)
        expect(calls.some((call) => call.includes("gh pr create"))).toBe(true)
        expect(calls.some((call) => call.includes("gh pr merge"))).toBe(false)
        expect(calls.some((call) => call.startsWith("git add --"))).toBe(true)
        expect(calls.some((call) => call.startsWith("git add -A"))).toBe(false)
        expect(
            calls.findIndex((call) => call.startsWith("git checkout -B")),
        ).toBeLessThan(calls.indexOf(migrationCall ?? ""))
        await expect(
            readFile(join(repo, ".cursorrules"), "utf8"),
        ).resolves.toContain("Fake Docs")
    })

    it("auto-detects GitBook and invokes the GitBook pipeline for the config root", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-gitbook-"))
        await mkdir(join(repo, "docs"), { recursive: true })
        await writeFile(
            join(repo, ".gitbook.yaml"),
            "root: ./docs\nstructure:\n  readme: README.md\n  summary: SUMMARY.md\n",
        )
        await writeFile(join(repo, "docs", "README.md"), "# Home\n")
        await writeFile(
            join(repo, "docs", "SUMMARY.md"),
            "* [Home](README.md)\n",
        )
        const calls: string[] = []

        const migration = await runMigrationBot({
            repositoryRoot: repo,
            toolkitRoot: "/toolkit",
            targetPath: "",
            branch: "margin/mintlify-migration",
            baseBranch: "main",
            createPr: true,
            generateAgentContext: false,
            exec: fakeExec(calls),
        })

        expect(migration.status).toBe("pr-created")
        const migrationCall = calls.find((call) =>
            call.startsWith("bun run migrate:gitbook"),
        )
        expect(migrationCall).toContain(`--source ${repo}`)
        expect(migrationCall).not.toContain(`--source ${join(repo, "docs")}`)
        expect(calls.some((call) => call.includes("migrate:mintlify"))).toBe(
            false,
        )
        expect(
            calls.some((call) =>
                call.includes("docs: migrate GitBook documentation to Margin"),
            ),
        ).toBe(true)
        expect(migration.sourceRoot).toBe(join(repo, "docs"))
    })

    it("updates the existing bot branch and pull request idempotently", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-repo-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Fake Docs", navigation: {} }),
        )
        await writeFile(join(repo, "index.mdx"), "# Old\n")
        const calls: string[] = []

        const migration = await runMigrationBot({
            repositoryRoot: repo,
            toolkitRoot: "/toolkit",
            targetPath: ".",
            branch: "margin/mintlify-migration",
            baseBranch: "main",
            createPr: true,
            generateAgentContext: true,
            exec: fakeExec(calls, {
                existingRemoteBranch: true,
                existingPr: true,
            }),
        })

        expect(migration.status).toBe("pr-updated")
        expect(migration.prNumber).toBe(42)
        expect(
            calls.some((call) => call.includes("push --force-with-lease")),
        ).toBe(true)
        expect(calls.some((call) => call.includes("gh pr edit 42"))).toBe(true)
        expect(calls.some((call) => call.includes("gh pr create"))).toBe(false)
    })

    it("refuses to reuse a bot branch with an open PR against another base", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-repo-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Fake Docs", navigation: {} }),
        )
        await writeFile(join(repo, "index.mdx"), "# Old\n")
        const calls: string[] = []

        await expect(
            runMigrationBot({
                repositoryRoot: repo,
                toolkitRoot: "/toolkit",
                targetPath: ".",
                branch: "margin/mintlify-migration",
                baseBranch: "main",
                createPr: true,
                generateAgentContext: true,
                exec: fakeExec(calls, {
                    existingRemoteBranch: true,
                    existingPr: true,
                    conflictingPr: true,
                }),
            }),
        ).rejects.toThrow("already has open PR #42 against release")
        expect(calls.some((call) => call.startsWith("git checkout"))).toBe(
            false,
        )
    })

    it("ignores identically named pull request branches owned by forks", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-repo-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Fake Docs", navigation: {} }),
        )
        await writeFile(join(repo, "index.mdx"), "# Old\n")
        const calls: string[] = []

        const migration = await runMigrationBot({
            repositoryRoot: repo,
            toolkitRoot: "/toolkit",
            targetPath: ".",
            branch: "margin/mintlify-migration",
            baseBranch: "main",
            createPr: true,
            generateAgentContext: true,
            exec: fakeExec(calls, {
                existingPr: true,
                conflictingPr: true,
                forkPr: true,
            }),
        })

        expect(migration.status).toBe("pr-created")
        expect(calls.some((call) => call.includes("gh pr edit"))).toBe(false)
    })

    it("refuses to publish migration output ignored by the target repository", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-repo-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Fake Docs", navigation: {} }),
        )
        await writeFile(join(repo, "index.mdx"), "# Old\n")
        const calls: string[] = []

        await expect(
            runMigrationBot({
                repositoryRoot: repo,
                toolkitRoot: "/toolkit",
                targetPath: ".",
                branch: "margin/mintlify-migration",
                baseBranch: "main",
                createPr: true,
                generateAgentContext: true,
                exec: fakeExec(calls, {
                    ignoredOutput: "guides/start.mdx\n",
                }),
            }),
        ).rejects.toThrow("ignored by the target repository")
        await expect(
            readFile(join(repo, "guides", "start.mdx"), "utf8"),
        ).rejects.toThrow()
        expect(calls.some((call) => call.startsWith("git add"))).toBe(false)
        expect(calls.some((call) => call.includes("git push"))).toBe(false)
    })

    it("accepts output paths beginning with a colon", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-repo-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Fake Docs", navigation: {} }),
        )
        await writeFile(join(repo, "index.mdx"), "# Old\n")
        const calls: string[] = []

        const migration = await runMigrationBot({
            repositoryRoot: repo,
            toolkitRoot: "/toolkit",
            targetPath: ".",
            branch: "margin/mintlify-migration",
            baseBranch: "main",
            createPr: false,
            generateAgentContext: true,
            exec: fakeExec(calls, { extraOutputFile: ":(draft).png" }),
        })

        expect(migration.status).toBe("applied")
        await expect(
            readFile(join(repo, ":(draft).png"), "utf8"),
        ).resolves.toBe("extra output\n")
    })

    it("resets an existing bot branch when regenerated output is unchanged", async () => {
        const repo = await mkdtemp(join(tmpdir(), "margin-bot-repo-"))
        await writeFile(
            join(repo, "docs.json"),
            JSON.stringify({ name: "Fake Docs", navigation: {} }),
        )
        await writeFile(join(repo, "index.mdx"), "# Old\n")
        const calls: string[] = []

        const migration = await runMigrationBot({
            repositoryRoot: repo,
            toolkitRoot: "/toolkit",
            targetPath: ".",
            branch: "margin/mintlify-migration",
            baseBranch: "main",
            createPr: true,
            generateAgentContext: true,
            exec: fakeExec(calls, {
                existingRemoteBranch: true,
                existingPr: true,
                cachedDiffCode: 0,
            }),
        })

        expect(migration.status).toBe("up-to-date")
        expect(migration.prNumber).toBe(42)
        expect(migration.prUrl).toBe("https://github.com/example/repo/pull/42")
        expect(
            calls.some((call) =>
                call.includes(
                    "push --force-with-lease origin HEAD:refs/heads/margin/mintlify-migration",
                ),
            ),
        ).toBe(true)
        expect(calls.some((call) => call.includes("git commit"))).toBe(false)
        expect(calls.some((call) => call.includes("gh pr edit"))).toBe(false)
    })
})
