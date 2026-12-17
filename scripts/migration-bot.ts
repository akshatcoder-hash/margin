#!/usr/bin/env bun
import { appendFile } from "node:fs/promises"
import { resolve } from "node:path"
import { MigrationBotError, runMigrationBot } from "../src/migration-bot/bot.ts"
import { locateMigrationSource } from "../src/migration-bot/detect.ts"

function readArgs(argv: string[]): {
    values: Map<string, string>
    flags: Set<string>
} {
    const values = new Map<string, string>()
    const flags = new Set<string>()
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (!arg.startsWith("--")) continue
        const [key, inline] = arg.slice(2).split("=", 2)
        if (inline !== undefined) {
            values.set(key, inline)
            continue
        }
        const next = argv[index + 1]
        if (next && !next.startsWith("--")) {
            values.set(key, next)
            index += 1
        } else {
            flags.add(key)
        }
    }
    return { values, flags }
}

function usage(): string {
    return `Usage: bun scripts/migration-bot.ts [options]

Options:
  --repo <path>              Target repository checkout (default: GITHUB_WORKSPACE or cwd)
  --toolkit <path>           Margin toolkit checkout (default: this repository)
  --source <path>            Docs root containing migration config, relative to --repo
  --platform <name>          auto, mintlify, or gitbook (default: auto)
  --target-path <path>       Repository-relative overlay target (default: detected docs root)
  --branch <name>            Bot-owned margin/* branch (default: platform-specific margin/* branch)
  --base <branch>            Base branch for the pull request (default: GITHUB_REF_NAME or main)
  --no-pr                    Apply the overlay locally without branch/commit/PR operations
  --no-agent-context         Do not generate .cursorrules and reusable agent prompts
  --help                     Show this help
`
}

async function main(): Promise<void> {
    const { values, flags } = readArgs(process.argv.slice(2))
    if (flags.has("help")) {
        console.log(usage())
        return
    }

    const repositoryRoot =
        values.get("repo") ?? process.env.GITHUB_WORKSPACE ?? process.cwd()
    const toolkitRoot = resolve(import.meta.dirname, "..")
    const baseBranch =
        values.get("base") ?? process.env.GITHUB_REF_NAME ?? "main"

    const platform = values.get("platform") ?? "auto"
    if (
        platform !== "auto" &&
        platform !== "mintlify" &&
        platform !== "gitbook"
    ) {
        console.error(
            `Invalid --platform "${platform}". Use auto, mintlify, or gitbook.`,
        )
        process.exitCode = 2
        return
    }

    let defaultBranch = "margin/mintlify-migration"
    if (!values.get("branch")) {
        try {
            const detected = await locateMigrationSource({
                repositoryRoot,
                sourcePath: values.get("source"),
                platform,
            })
            if (detected.platform === "gitbook")
                defaultBranch = "margin/gitbook-migration"
        } catch {
            // runMigrationBot reports the authoritative detection error.
        }
    }

    const result = await runMigrationBot({
        repositoryRoot,
        toolkitRoot: values.get("toolkit") ?? toolkitRoot,
        sourcePath: values.get("source"),
        platform,
        targetPath: values.get("target-path") ?? "",
        branch: values.get("branch") || defaultBranch,
        baseBranch,
        createPr: !flags.has("no-pr"),
        generateAgentContext: !flags.has("no-agent-context"),
    })

    console.log(
        `Migration ${result.status}: ${result.copiedFiles.length} files applied${result.prUrl ? `, PR: ${result.prUrl}` : ""}`,
    )
}

main().catch(async (error) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(message)
    if (process.env.GITHUB_STEP_SUMMARY)
        await appendFile(
            process.env.GITHUB_STEP_SUMMARY,
            `## Migration failed\n\n${message}\n`,
            "utf8",
        )
    process.exitCode = error instanceof MigrationBotError ? error.exitCode : 1
})
