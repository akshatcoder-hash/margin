import { mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import {
    basename,
    dirname,
    isAbsolute,
    join,
    parse,
    relative,
    resolve,
} from "node:path"
import { z } from "zod"
import {
    compileDocs,
    type DocsSnapshotFile,
    type DocsViolation,
    readDocsDir,
} from "../ingest"
import {
    CONFIG_EXTENSION_KEY,
    type ConfigDisposition,
    configDispositionSchema,
    configExtensionSchema,
    diagnosticSchema,
    docsConfigSupersetSchema,
    integrationsSchema,
} from "../types/docs"

export const migrationFieldReportSchema = z.object({
    path: z.string(),
    disposition: configDispositionSchema,
    reason: z.string(),
    suggestion: z.string().optional(),
})
export type MigrationFieldReport = z.infer<typeof migrationFieldReportSchema>

export const migrationViolationSchema = z.object({
    path: z.string(),
    message: z.string(),
    line: z.number().optional(),
})

export const migrationReportSchema = z.object({
    version: z.literal(1),
    status: z.enum(["passed", "failed"]),
    platform: z.enum(["mintlify", "gitbook"]).optional(),
    source: z.string(),
    out: z.string(),
    generatedAt: z.string(),
    files: z.object({ copied: z.number().int().nonnegative() }),
    transformations: z.array(z.string()),
    config: z.object({
        file: z.string().nullable(),
        legacyMintJson: z.boolean(),
        fields: z.array(migrationFieldReportSchema),
    }),
    pages: z.object({ count: z.number().int().nonnegative() }),
    diagnostics: z.array(diagnosticSchema),
    violations: z.array(migrationViolationSchema),
})
export type MigrationReport = z.infer<typeof migrationReportSchema>

interface DispositionInfo {
    disposition: ConfigDisposition
    reason: string
    suggestion?: string
}

const supported = (reason: string): DispositionInfo => ({
    disposition: "supported",
    reason,
})
const adapted = (reason: string, suggestion?: string): DispositionInfo => ({
    disposition: "adapted",
    reason,
    ...(suggestion ? { suggestion } : {}),
})
const ignored = (reason: string, suggestion?: string): DispositionInfo => ({
    disposition: "ignored",
    reason,
    ...(suggestion ? { suggestion } : {}),
})
const extended = (reason: string): DispositionInfo => ({
    disposition: "extended",
    reason,
})

const TOP_LEVEL_DISPOSITIONS: Record<string, DispositionInfo> = {
    $schema: ignored(
        "Editor tooling only; Margin publishes its own superset schema.",
    ),
    theme: adapted(
        "Selects the nearest framework-owned layout preset and palette, not a byte-exact Mintlify layout reproduction.",
        "Review the rendered layout; use x-margin.tokens or sanitized CSS only for deliberate adjustments.",
    ),
    name: supported(
        "Used for the site title, navbar, metadata, and agent indexes.",
    ),
    description: supported(
        "Used as the site-level SEO and agent-index description default.",
    ),
    public: ignored(
        "Margin serves migrated documentation publicly; this flag is not access control.",
        "Enforce access in the deployment layer if private documentation is required.",
    ),
    colors: supported("Maps Mintlify color roles onto Margin theme tokens."),
    logo: supported(
        "Preserves authored light and dark logo assets and click-through behavior.",
    ),
    favicon: supported("Preserves authored favicon assets."),
    appearance: adapted(
        "Maps default mode and strict mode onto Margin's theme provider rather than Mintlify's exact chrome behavior.",
    ),
    background: adapted(
        "Maps colors, images, and decorations to framework-owned CSS and asset handling.",
    ),
    fonts: adapted(
        "Maps authored font configuration to Margin font faces and theme tokens; loading behavior can differ from Mintlify.",
    ),
    icons: adapted(
        "Lucide is native; FontAwesome and Tabler use Margin's best-effort icon mapping.",
    ),
    styling: adapted(
        "Code block, eyebrow, and formatting settings map to Margin's compile-time rendering pipeline.",
    ),
    navbar: supported(
        "Preserves validated navbar links and primary actions; unsupported live counters are ignored.",
    ),
    footer: supported("Preserves validated footer columns and social links."),
    banner: supported(
        "Preserves banner content, type, color, and dismissal behavior.",
    ),
    search: supported(
        "Preserves the authored search prompt while Margin owns the search backend.",
    ),
    navigation: supported(
        "Uses the authored navigation as the authoritative sidebar while unlisted pages remain URL-reachable.",
    ),
    seo: supported(
        "Preserves supported meta tags, indexing, organization identity, and trailing-slash behavior.",
    ),
    redirects: supported(
        "Preserves Mintlify redirect patterns and permanent or temporary status behavior.",
    ),
    api: adapted(
        "OpenAPI is supported; playground and rendering options map to Margin's OpenAPI implementation, and some API features are ignored.",
    ),
    openapi: supported(
        "Legacy OpenAPI entries are preserved through Margin's OpenAPI pipeline.",
    ),
    integrations: supported(
        "Framework-owned, key-only analytics and chat integrations are supported; executable containers or arbitrary script origins are dropped with diagnostics.",
    ),
    contextual: adapted(
        "Supported contextual options map to Markdown, PDF, and assistant handoff surfaces; unknown options are ignored.",
    ),
    errors: supported("Preserves the authored custom 404 behavior."),
    thumbnails: adapted(
        "Maps social-card settings to Margin's ingest-time OG asset pipeline.",
    ),
    interaction: adapted(
        "Maps drilldown behavior onto Margin navigation folders.",
    ),
    metadata: supported("Preserves timestamp display configuration."),
    feedback: supported("Preserves supported feedback widgets."),
    variations: supported(
        "Preserves site-wide content variations and View switching.",
    ),
    variables: supported(
        "Substitutes string variables into MDX at compile time.",
    ),
    markdown: supported("Preserves AI-facing schema and instruction settings."),
    [CONFIG_EXTENSION_KEY]: extended(
        "Margin-specific extension namespace; keys are optional and independent of Mintlify compatibility.",
    ),
}

const NESTED_DISPOSITIONS: Record<string, DispositionInfo> = {
    "api.openapi": supported(
        "OpenAPI documents are discovered, rendered, and downloadable.",
    ),
    "api.asyncapi": ignored(
        "AsyncAPI is reserved but not rendered.",
        "Keep AsyncAPI source files for reference or publish them separately.",
    ),
    "api.playground": adapted(
        "Display, proxy, and credential behavior map to Margin's OpenAPI playground with some semantic differences.",
    ),
    "api.params": adapted(
        "OpenAPI parameter rendering is best-effort; unsupported pill rendering is diagnosed.",
    ),
    "api.examples": adapted(
        "OpenAPI example generation and prefill behavior map to Margin's sample generator with documented unsupported edges.",
    ),
    "api.url": adapted(
        "Controls how endpoint URLs are displayed within Margin's OpenAPI pages.",
    ),
    "api.mdx": ignored(
        "Manual API-page server/auth configuration has no API console implementation.",
        "Use an OpenAPI document for interactive API pages.",
    ),
    "styling.eyebrows": adapted(
        "Rendered as a Margin CSS/navigation presentation choice.",
    ),
    "styling.latex": supported("Enables compile-time KaTeX rendering."),
    "styling.codeblocks": supported(
        "Maps Shiki themes and custom grammars into compile-time highlighting.",
    ),
    "icons.library": adapted(
        "Lucide is native; FontAwesome and Tabler resolve through Margin's best-effort icon vocabulary.",
    ),
    "search.prompt": supported("Used as the search input placeholder."),
    "metadata.timestamp": supported("Enables git-backed page timestamps."),
    "interaction.drilldown": adapted(
        "Maps group click behavior onto Margin navigation folders.",
    ),
    "markdown.schema": supported("Controls schema links in AI-facing indexes."),
    "markdown.instructions": supported(
        "Appends site instructions to AI-facing Markdown, indexes, MCP reads, and context bundles.",
    ),
    "contextual.options": adapted(
        "Supported options map to Margin's Markdown, PDF, and assistant handoff actions; unknown options are ignored.",
    ),
    "contextual.display": adapted(
        "Controls placement of Margin's contextual action affordance.",
    ),
    "feedback.thumbsRating": supported("Enables page thumb feedback."),
    "feedback.suggestEdit": supported("Enables the suggest-edit affordance."),
    "feedback.raiseIssue": supported("Enables the raise-issue affordance."),
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function integrationDisposition(key: string): DispositionInfo {
    if (key === "gtm")
        return ignored(
            "A Google Tag Manager container can execute tenant-authored JavaScript, so Margin never injects it.",
            "Use a supported key-only analytics integration instead.",
        )
    if (key in integrationsSchema.shape)
        return supported(
            "Supported through Margin's framework-owned, key-only integration loader; executable origin selectors are still dropped.",
        )
    return ignored(
        "Unknown integration vendors are tolerated but never executed.",
        "Use one of Margin's supported integration providers.",
    )
}

export function reportConfigFields(rawConfig: unknown): MigrationFieldReport[] {
    if (!isRecord(rawConfig)) return []
    const reports: MigrationFieldReport[] = []
    const knownTopLevel = new Set(Object.keys(docsConfigSupersetSchema.shape))
    const knownExtensionKeys = new Set(Object.keys(configExtensionSchema.shape))

    for (const [key, value] of Object.entries(rawConfig)) {
        const top = TOP_LEVEL_DISPOSITIONS[key]
        reports.push({
            path: key,
            ...(top ??
                (knownTopLevel.has(key)
                    ? supported("Recognized by the Margin docs.json superset.")
                    : ignored(
                          "Unknown top-level fields are tolerated but ignored.",
                          "Remove the field or move Margin-specific configuration under x-margin.",
                      ))),
        })

        if (!isRecord(value)) continue
        if (key === "integrations") {
            for (const integration of Object.keys(value)) {
                reports.push({
                    path: `integrations.${integration}`,
                    ...integrationDisposition(integration),
                })
            }
            continue
        }
        if (key === CONFIG_EXTENSION_KEY) {
            for (const extensionKey of Object.keys(value)) {
                reports.push({
                    path: `${CONFIG_EXTENSION_KEY}.${extensionKey}`,
                    ...(knownExtensionKeys.has(extensionKey)
                        ? extended("Margin-specific extension setting.")
                        : ignored(
                              "Unknown x-margin keys are tolerated but ignored.",
                          )),
                })
            }
            continue
        }
        for (const childKey of Object.keys(value)) {
            const path = `${key}.${childKey}`
            const nested = NESTED_DISPOSITIONS[path]
            if (nested) reports.push({ path, ...nested })
        }
    }
    return reports
}

function rawConfigObject(files: DocsSnapshotFile[]): unknown {
    const file = files.find(
        (candidate) =>
            candidate.kind === "text" &&
            (candidate.path === "docs.json" || candidate.path === "mint.json"),
    )
    if (file?.kind !== "text") return null
    try {
        return JSON.parse(file.content)
    } catch {
        return null
    }
}

function configFileName(files: DocsSnapshotFile[]): string | null {
    if (files.some((file) => file.path === "docs.json")) return "docs.json"
    if (files.some((file) => file.path === "mint.json")) return "mint.json"
    return null
}

function isWithin(parent: string, child: string): boolean {
    const rel = relative(parent, child)
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

async function canonicalPath(path: string): Promise<string> {
    const missing: string[] = []
    let current = resolve(path)
    while (true) {
        try {
            return join(await realpath(current), ...missing)
        } catch (error) {
            if (!isRecord(error) || error.code !== "ENOENT") throw error
            missing.unshift(basename(current))
            current = dirname(current)
        }
    }
}

async function prepareOutputDir(out: string, force: boolean): Promise<void> {
    let exists = false
    try {
        const info = await stat(out)
        exists = true
        if (!info.isDirectory())
            throw new Error(`output path exists and is not a directory: ${out}`)
    } catch (error) {
        if (!isRecord(error) || error.code !== "ENOENT") throw error
    }
    if (exists && (await readdir(out)).length > 0) {
        if (!force)
            throw new Error(
                `output directory is not empty: ${out} (pass --force to replace it)`,
            )
        if (out === parse(out).root)
            throw new Error(`refusing to replace filesystem root: ${out}`)
        await rm(out, { recursive: true, force: true })
    }
    await mkdir(out, { recursive: true })
}

function safeOutputPath(out: string, path: string): string {
    const normalized = path.replaceAll("\\", "/")
    if (
        normalized.startsWith("/") ||
        normalized
            .split("/")
            .some((part) => part === "" || part === "." || part === "..")
    )
        throw new Error(`unsafe docs snapshot path: ${path}`)
    return join(out, ...normalized.split("/"))
}

async function writeSnapshot(
    files: DocsSnapshotFile[],
    out: string,
    legacyMintJson: boolean,
): Promise<{ copied: number; transformations: string[] }> {
    const writes = new Map<string, DocsSnapshotFile>()
    for (const file of files) {
        if (/^\.(mintignore|docsignore)$/i.test(file.path)) continue
        const outputPath =
            legacyMintJson && file.path === "mint.json"
                ? "docs.json"
                : file.path
        if (writes.has(outputPath))
            throw new Error(`migration would write ${outputPath} twice`)
        writes.set(outputPath, file)
    }
    for (const [path, file] of [...writes.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
    )) {
        const destination = safeOutputPath(out, path)
        await mkdir(dirname(destination), { recursive: true })
        if (file.kind === "text")
            await writeFile(destination, file.content, "utf8")
        else await writeFile(destination, file.bytes)
    }
    return {
        copied: writes.size,
        transformations: legacyMintJson ? ["mint.json → docs.json"] : [],
    }
}

function violationsOf(
    result: DocsViolation[],
): z.infer<typeof migrationViolationSchema>[] {
    return result.map((violation) => ({
        path: violation.path,
        message: violation.message,
        ...(violation.line === undefined ? {} : { line: violation.line }),
    }))
}

export interface MigrateMintlifyOptions {
    source: string
    out: string
    force?: boolean
    reportPath?: string
}

export async function migrateMintlify(
    options: MigrateMintlifyOptions,
): Promise<MigrationReport> {
    const source = resolve(options.source)
    const out = resolve(options.out)
    const canonicalSource = await canonicalPath(source)
    const canonicalOut = await canonicalPath(out)
    if (
        isWithin(canonicalSource, canonicalOut) ||
        isWithin(canonicalOut, canonicalSource)
    )
        throw new Error(
            "source and output directories must not contain one another",
        )
    if (options.reportPath) {
        const canonicalReportPath = await canonicalPath(options.reportPath)
        if (
            isWithin(canonicalSource, canonicalReportPath) ||
            isWithin(canonicalOut, canonicalReportPath)
        )
            throw new Error(
                "report path must be outside the source and output directories",
            )
    }
    const sourceInfo = await stat(source).catch(() => null)
    if (!sourceInfo?.isDirectory())
        throw new Error(`source directory does not exist: ${source}`)

    const snapshot = await readDocsDir(source)
    const compiled = await compileDocs(snapshot.files)
    const configFile = configFileName(snapshot.files)
    const legacyMintJson = configFile === "mint.json"
    const fields = reportConfigFields(rawConfigObject(snapshot.files))
    const generatedAt = new Date().toISOString()

    if (!compiled.ok) {
        return migrationReportSchema.parse({
            version: 1,
            status: "failed",
            platform: "mintlify",
            source,
            out,
            generatedAt,
            files: { copied: 0 },
            transformations: [],
            config: { file: configFile, legacyMintJson, fields },
            pages: { count: 0 },
            diagnostics: snapshot.diagnostics,
            violations: violationsOf(compiled.violations),
        })
    }

    await prepareOutputDir(out, options.force === true)
    const written = await writeSnapshot(snapshot.files, out, legacyMintJson)
    return migrationReportSchema.parse({
        version: 1,
        status: "passed",
        platform: "mintlify",
        source,
        out,
        generatedAt,
        files: { copied: written.copied },
        transformations: written.transformations,
        config: { file: configFile, legacyMintJson, fields },
        pages: { count: compiled.pages.length },
        diagnostics: [...snapshot.diagnostics, ...compiled.diagnostics],
        violations: [],
    })
}
