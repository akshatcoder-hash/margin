/**
 * Local Docusaurus → Margin migration pipeline. Converts a Docusaurus docs
 * tree without mutating the source, validates the output with the real ingest
 * compiler, and emits a machine-readable migration report for automation.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { parseArgs } from "node:util"
import { migrateDocusaurus } from "../src/migrate/docusaurus"

const { values: flags } = parseArgs({
    options: {
        source: { type: "string" },
        out: { type: "string" },
        json: { type: "string" },
        force: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
})

const usage = `Usage: bun scripts/migrate-docusaurus.ts --source <dir> --out <dir> [--json <report>] [--force]

Converts a Docusaurus documentation site into a Margin-ready output directory,
validates it with Margin's ingest compiler, and writes a versioned migration
report. The source tree is never modified.

  --source  Docusaurus site directory containing docusaurus.config.js/ts
  --out     Empty output directory for the migrated docs tree
  --json    Write the machine-readable migration report to this path outside both trees
  --force   Replace a non-empty output directory
  --help    Show this help

Exit codes: 0 migration completed (warnings may remain), 1 operational error,
2 source content or configuration failed validation.`

if (flags.help) {
    console.log(usage)
    process.exit(0)
}

if (!flags.source || !flags.out) {
    console.error(usage)
    process.exit(1)
}

try {
    const report = await migrateDocusaurus({
        source: flags.source,
        out: flags.out,
        force: flags.force,
        reportPath: flags.json,
    })
    if (flags.json) {
        const reportPath = resolve(flags.json)
        await mkdir(dirname(reportPath), { recursive: true })
        await writeFile(
            reportPath,
            `${JSON.stringify(report, null, 2)}\n`,
            "utf8",
        )
    }

    const warnings = report.diagnostics.filter(
        (diagnostic) => diagnostic.severity !== "info",
    )
    console.log(
        `[migrate] ${report.status}: ${report.files.copied} files, ${report.pages.count} pages, ${report.diagnostics.length} diagnostics (${warnings.length} warnings/errors)`,
    )
    for (const transformation of report.transformations)
        console.log(`[migrate]   transformation: ${transformation}`)
    for (const diagnostic of report.diagnostics)
        console.log(
            `[migrate]   ${diagnostic.severity}: ${diagnostic.path ? `${diagnostic.path}: ` : ""}${diagnostic.message}`,
        )
    if (report.status === "failed") {
        for (const violation of report.violations)
            console.error(
                `[migrate]   violation: ${violation.path}${violation.line ? `:${violation.line}` : ""}: ${violation.message}`,
            )
        process.exitCode = 2
    }
} catch (error) {
    console.error(
        `[migrate] error: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
}
