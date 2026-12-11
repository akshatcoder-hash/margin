#!/usr/bin/env bun
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
    renderAgentContextFiles,
    scanAgentDocs,
} from "../src/agent-context/generator.ts"
import { errorCode } from "../src/lib/error-code.ts"

function valueFor(argv: string[], name: string): string | undefined {
    const prefix = `--${name}=`
    const inline = argv.find((arg) => arg.startsWith(prefix))
    if (inline) return inline.slice(prefix.length)
    const index = argv.indexOf(`--${name}`)
    return index >= 0 ? argv[index + 1] : undefined
}

function usage(): string {
    return `Usage: bun scripts/generate-agent-context.ts [options]

Options:
  --docs-dir <path>  Documentation tree to scan (default: docs)
  --out-dir <path>   Repository/output root receiving generated files (default: docs-dir)
  --check            Fail when generated files differ without rewriting them
  --help             Show this help

Generated files:
  .cursorrules
  .agents/prompts/margin-docs-maintenance.md
  .agents/prompts/margin-migration-review.md
`
}

async function main(): Promise<void> {
    const argv = process.argv.slice(2)
    if (argv.includes("--help")) {
        console.log(usage())
        return
    }
    const docsDir = resolve(valueFor(argv, "docs-dir") ?? "docs")
    const outDir = resolve(valueFor(argv, "out-dir") ?? docsDir)
    const check = argv.includes("--check")
    const files = renderAgentContextFiles(await scanAgentDocs(docsDir))
    const changed: string[] = []

    for (const [path, content] of Object.entries(files)) {
        const full = join(outDir, path)
        let current: string | null = null
        try {
            current = await readFile(full, "utf8")
        } catch (error) {
            if (errorCode(error) !== "ENOENT") throw error
        }
        if (current === content) continue
        changed.push(path)
        if (!check) {
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, content, "utf8")
        }
    }

    if (check && changed.length > 0) {
        console.error(
            `Generated agent context is out of date: ${changed.join(", ")}`,
        )
        process.exitCode = 1
        return
    }
    console.log(
        changed.length === 0
            ? "Agent context is up to date."
            : `${check ? "Would write" : "Wrote"} ${changed.length} agent context files: ${changed.join(", ")}`,
    )
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
})
