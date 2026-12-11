import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { auditDocsTree } from "./index.ts"
import type { AuditFinding, AuditReport } from "./types.ts"

const HELP = `Usage: margin audit [docs-dir] [options]

Audit a local Markdown/MDX documentation tree for agent-ingestion quality.
No network access or Margin server is required.

Arguments:
  docs-dir                  Documentation root (default: docs/ when present, otherwise .)

Options:
  --config <path>           docs.json or mint.json path, resolved against docs-dir unless absolute
  --format <human|json>     Output format (default: human)
  --output <path>           Write the report to a file instead of stdout
  --fail-under <score>      Exit 1 when the overall score is below this 0-100 threshold (default: 0)
  --strict                  Exit 1 on any warning-severity finding (errors always fail)
  --large-page-tokens <n>   Estimated per-page token budget (default: 2400)
  -h, --help                Show this help

Exit codes:
  0  Audit completed and the quality gate passed
  1  Audit completed but the quality gate failed
  2  Usage error, unreadable input, or another operational failure
`

interface AuditGate {
    failUnder: number
    strict: boolean
    passed: boolean
    reasons: string[]
}

function terminalSafe(value: string): string {
    let output = ""
    for (const character of value) {
        const code = character.charCodeAt(0)
        output +=
            code < 32 || (code >= 127 && code <= 159)
                ? `\\u${code.toString(16).padStart(4, "0")}`
                : character
    }
    return output
}

function severityRank(severity: AuditFinding["severity"]): number {
    if (severity === "error") return 0
    if (severity === "warning") return 1
    return 2
}

function formatHuman(report: AuditReport, gate: AuditGate): string {
    const lines = [
        `Margin audit — ${terminalSafe(report.root)}`,
        "",
        `Score: ${report.score}/100 (${gate.passed ? "quality gate passed" : "quality gate failed"})`,
        `Dimensions: token efficiency ${report.dimensions["token-efficiency"]}/100 · agent readability ${report.dimensions["agent-readability"]}/100 · metadata ${report.dimensions.metadata}/100`,
        `Files: ${report.summary.filesAudited} page(s), ${report.summary.snippetsAudited} snippet(s) · ${report.summary.words} words · about ${report.summary.estimatedTokens} tokens (heuristic)`,
        `Findings: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ${report.summary.info} info`,
    ]
    if (report.config.status === "absent")
        lines.push(
            "Config: none found; filesystem and frontmatter metadata were audited",
        )
    else
        lines.push(
            `Config: ${terminalSafe(report.config.path)} (${report.config.format}, ${report.config.status})`,
        )
    if (!gate.passed)
        lines.push(`Gate: ${terminalSafe(gate.reasons.join("; "))}`)
    lines.push("", report.scoring.tokenEstimate, "")

    if (report.findings.length === 0) {
        lines.push("No findings.")
        return `${lines.join("\n")}\n`
    }

    const grouped = new Map<string, AuditFinding[]>()
    for (const item of report.findings) {
        const key = item.path ?? "(tree)"
        grouped.set(key, [...(grouped.get(key) ?? []), item])
    }
    for (const [path, items] of grouped) {
        lines.push(terminalSafe(path))
        items.sort(
            (a, b) =>
                severityRank(a.severity) - severityRank(b.severity) ||
                a.rule.localeCompare(b.rule),
        )
        for (const item of items) {
            lines.push(
                `  ${item.severity} ${item.rule}: ${terminalSafe(item.message)} (−${item.deduction} ${item.dimension})`,
                `    why: ${terminalSafe(item.rationale)}`,
                `    fix: ${terminalSafe(item.recommendation)}`,
            )
        }
        lines.push("")
    }
    return `${lines.join("\n").trimEnd()}\n`
}

function parseScore(raw: string, flag: string): number {
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0 || value > 100)
        throw new Error(`${flag} must be a number from 0 to 100`)
    return value
}

function parsePositiveInteger(raw: string, flag: string): number {
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 1)
        throw new Error(`${flag} must be a positive integer`)
    return value
}

/** Run the Margin CLI. Returning the exit code keeps the bin entry thin and
 * lets tests exercise quality gates without replacing process.exit. */
export async function runMarginCli(argv: readonly string[]): Promise<number> {
    try {
        const [command, ...rest] = argv
        if (command === undefined || command === "--help" || command === "-h") {
            process.stdout.write(HELP)
            return 0
        }
        if (command !== "audit") {
            process.stderr.write(`Unknown command "${command}".\n\n${HELP}`)
            return 2
        }

        const { values: flags, positionals } = parseArgs({
            args: rest,
            allowPositionals: true,
            strict: true,
            options: {
                config: { type: "string" },
                format: { type: "string", default: "human" },
                output: { type: "string" },
                "fail-under": { type: "string", default: "0" },
                strict: { type: "boolean", default: false },
                "large-page-tokens": { type: "string", default: "2400" },
                help: { type: "boolean", short: "h", default: false },
            },
        })
        if (flags.help) {
            process.stdout.write(HELP)
            return 0
        }
        if (positionals.length > 1)
            throw new Error("expected at most one docs directory")

        const format = flags.format
        if (format !== "human" && format !== "json")
            throw new Error("--format must be human or json")
        const failUnder = parseScore(flags["fail-under"], "--fail-under")
        const largePageTokens = parsePositiveInteger(
            flags["large-page-tokens"],
            "--large-page-tokens",
        )
        const docsDir = resolve(
            positionals[0] ?? (existsSync("docs") ? "docs" : "."),
        )
        const report = await auditDocsTree(docsDir, {
            configPath: flags.config,
            largePageTokens,
        })

        const reasons: string[] = []
        if (report.score < failUnder)
            reasons.push(
                `score ${report.score}/100 is below --fail-under ${failUnder}`,
            )
        const errorFindings = report.findings.filter(
            (item) => item.severity === "error",
        )
        if (errorFindings.length > 0)
            reasons.push(`found ${errorFindings.length} error finding(s)`)
        const warningFindings = report.findings.filter(
            (item) => item.severity === "warning",
        )
        if (flags.strict && warningFindings.length > 0)
            reasons.push(
                `--strict found ${warningFindings.length} warning finding(s)`,
            )
        const gate: AuditGate = {
            failUnder,
            strict: flags.strict,
            passed: reasons.length === 0,
            reasons,
        }
        const output =
            format === "json"
                ? `${JSON.stringify({ ...report, gate }, null, 2)}\n`
                : formatHuman(report, gate)
        if (flags.output) {
            await writeFile(flags.output, output, "utf8")
            process.stdout.write(`Wrote audit report to ${flags.output}\n`)
        } else {
            process.stdout.write(output)
        }
        return gate.passed ? 0 : 1
    } catch (error) {
        process.stderr.write(
            `margin audit: ${error instanceof Error ? error.message : String(error)}\n`,
        )
        return 2
    }
}
