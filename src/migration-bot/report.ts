export type MigrationReportSummary = {
    raw: Record<string, unknown>
    status: string | null
    warnings: string[]
    errors: string[]
    transformations: string[]
    configFields: string[]
    filesWritten: number | null
}

export type MigrationCommand = {
    command: string
    args: string[]
    cwd: string
    display: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function textEntries(value: unknown): string[] {
    if (typeof value === "string") return [value]
    if (Array.isArray(value)) return value.flatMap(textEntries)
    if (isRecord(value)) {
        if (typeof value.message === "string") return [value.message]
        if (typeof value.code === "string" && typeof value.path === "string")
            return [`${value.code}: ${value.path}`]
    }
    return []
}

function diagnosticEntries(
    value: unknown,
    severity: "info" | "warn" | "error",
): string[] {
    if (!Array.isArray(value)) return []
    return value.flatMap((item) => {
        if (!isRecord(item) || item.severity !== severity) return []
        if (typeof item.message !== "string") return []
        const path = typeof item.path === "string" ? ` (${item.path})` : ""
        const code = typeof item.code === "string" ? `${item.code}: ` : ""
        return [`${code}${item.message}${path}`]
    })
}

function firstNumber(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (Array.isArray(value)) return value.length
    return null
}

/** Parse the versioned migration report while tolerating additive fields. */
export function summarizeMigrationReport(
    input: unknown,
): MigrationReportSummary {
    const raw = isRecord(input) ? input : {}
    const files = isRecord(raw.files) ? raw.files : {}
    const config = isRecord(raw.config) ? raw.config : {}
    const configFields = Array.isArray(config.fields)
        ? config.fields.flatMap((field) => {
              if (!isRecord(field)) return []
              if (
                  typeof field.path !== "string" ||
                  typeof field.disposition !== "string" ||
                  typeof field.reason !== "string"
              )
                  return []
              return [`\`${field.path}\` ${field.disposition}: ${field.reason}`]
          })
        : []
    const warnings = [
        ...textEntries(raw.warnings),
        ...diagnosticEntries(raw.diagnostics, "warn"),
        ...diagnosticEntries(raw.diagnostics, "info"),
    ]
    const errors = [
        ...textEntries(raw.errors),
        ...diagnosticEntries(raw.diagnostics, "error"),
        ...textEntries(raw.violations),
    ]
    const transformations = Array.isArray(raw.transformations)
        ? raw.transformations.filter(
              (transformation): transformation is string =>
                  typeof transformation === "string",
          )
        : []
    const filesWritten =
        firstNumber(raw.filesWritten) ??
        firstNumber(files.copied) ??
        firstNumber(raw.files)
    return {
        raw,
        status: typeof raw.status === "string" ? raw.status : null,
        warnings,
        errors,
        transformations,
        configFields,
        filesWritten,
    }
}

export function migrationPlatformLabel(
    platform: "mintlify" | "gitbook",
): string {
    return platform === "gitbook" ? "GitBook" : "Mintlify"
}

/** The cross-session migration pipeline contract. The bot invokes it as an
 * external command and never reimplements conversion behavior. */
export function buildMigrationCommand(input: {
    toolkitRoot: string
    sourceRoot: string
    outputRoot: string
    reportPath: string
    platform?: "mintlify" | "gitbook"
}): MigrationCommand {
    const platform = input.platform ?? "mintlify"
    const args = [
        "run",
        platform === "gitbook" ? "migrate:gitbook" : "migrate:mintlify",
        "--",
        "--source",
        input.sourceRoot,
        "--out",
        input.outputRoot,
        "--json",
        input.reportPath,
    ]
    return {
        command: "bun",
        args,
        cwd: input.toolkitRoot,
        display: `bun ${args.join(" ")}`,
    }
}

export function validateBotBranch(branch: string): void {
    if (!/^margin\/[a-z0-9][a-z0-9/_-]*$/i.test(branch))
        throw new Error(
            `Refusing to use migration branch "${branch}". Use a bot-owned margin/* branch so user branches cannot be reset.`,
        )
}

function bulletList(values: string[], empty: string, limit = 12): string[] {
    if (values.length === 0) return [`- ${empty}`]
    return [
        ...values.slice(0, limit).map((value) => `- ${value}`),
        ...(values.length > limit
            ? [`- …and ${values.length - limit} more`]
            : []),
    ]
}

/** Render a review-focused PR body. It deliberately excludes dates and SHAs so
 * rerunning the same migration produces the same review text. */
export function renderPullRequestBody(input: {
    sourceRoot: string
    targetPath: string
    migrationCommand: string
    report: MigrationReportSummary
    copiedFiles: string[]
    generatedFiles: string[]
    platform?: "mintlify" | "gitbook"
}): string {
    const target = input.targetPath || "."
    const platform = input.platform ?? "mintlify"
    const label = migrationPlatformLabel(platform)
    return [
        `## ${label} → Margin migration`,
        "",
        "This pull request was opened by the Margin migration workflow. It is reviewable output only: the workflow does not auto-merge and does not rewrite the source branch directly.",
        "",
        "### Summary",
        "",
        `- Source docs root: \`${input.sourceRoot}\``,
        `- Applied overlay target: \`${target}\``,
        `- Files emitted/applied: ${input.copiedFiles.length}`,
        `- Agent context files generated: ${input.generatedFiles.length}`,
        `- Migration status: ${input.report.status ?? "not reported"}`,
        `- Migration command: \`${input.migrationCommand}\``,
        "",
        "### Transformations",
        "",
        ...bulletList(
            input.report.transformations.map(
                (transformation) => `\`${transformation}\``,
            ),
            "No transformations reported.",
        ),
        "",
        "### Configuration field dispositions",
        "",
        ...bulletList(
            input.report.configFields,
            "No configuration field dispositions reported.",
        ),
        "",
        "### Migration diagnostics",
        "",
        "Warnings:",
        ...bulletList(input.report.warnings, "No warnings reported."),
        "",
        "Errors:",
        ...bulletList(input.report.errors, "No errors reported."),
        "",
        "### Generated agent context",
        "",
        ...bulletList(
            input.generatedFiles.map((file) => `\`${file}\``),
            "Agent context generation was disabled or produced no files.",
        ),
        "",
        "These files tailor local coding agents to the migrated documentation. They are convenience artifacts, not evidence that the documentation renders.",
        "",
        "### Changed files in this migration",
        "",
        ...bulletList(
            input.copiedFiles.map((file) => `\`${file}\``),
            "No file changes were produced; this migration is already up to date.",
            40,
        ),
        "",
        "### Review checklist",
        "",
        "- Review configuration mappings and migration warnings before merging.",
        "- Run the real ingest/build validation for the target deployment.",
        "- Inspect representative pages, assets, snippets, redirects, and OpenAPI references.",
        "- Confirm no credentials or private customer content were introduced.",
        "",
    ].join("\n")
}
