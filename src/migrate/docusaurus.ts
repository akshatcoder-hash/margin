import {
    mkdir,
    readdir,
    readFile,
    realpath,
    rm,
    stat,
    writeFile,
} from "node:fs/promises"
import {
    basename,
    dirname,
    isAbsolute,
    join,
    parse,
    posix,
    relative,
    resolve,
} from "node:path"
import { parse as parseYaml, stringify as stringifyYaml } from "yaml"
import { z } from "zod"
import {
    compileDocs,
    type DocsSnapshotFile,
    type DocsViolation,
    readDocsDir,
} from "../ingest"
import type { Diagnostic, GroupNode, PageRef } from "../types/docs"
import {
    type MigrationFieldReport,
    migrationReportSchema,
    type migrationViolationSchema,
} from "./mintlify"
import {
    readStaticExportedObject,
    type StaticJsObject,
    type StaticJsValue,
} from "./static-js-object"

export const docusaurusMigrationReportSchema = migrationReportSchema.extend({
    platform: z.literal("docusaurus"),
})
export type DocusaurusMigrationReport = z.infer<
    typeof docusaurusMigrationReportSchema
>

export const DOCUSAURUS_CONFIG_FILES = [
    "docusaurus.config.js",
    "docusaurus.config.mjs",
    "docusaurus.config.ts",
    "docusaurus.config.cjs",
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStaticObject(
    value: StaticJsValue | undefined,
): value is StaticJsObject {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function staticArray(value: StaticJsValue | undefined): StaticJsValue[] {
    return Array.isArray(value) ? value : []
}

function staticString(value: StaticJsValue | undefined): string | null {
    return typeof value === "string" && value.trim() !== "" ? value : null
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
): Promise<number> {
    const writes = new Map<string, DocsSnapshotFile>()
    for (const file of files) {
        if (writes.has(file.path))
            throw new Error(`migration would write ${file.path} twice`)
        writes.set(file.path, file)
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
    return writes.size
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

function humanize(value: string): string {
    return value
        .replace(/\.(mdx|md)$/i, "")
        .split(/[-_]+/)
        .filter(Boolean)
        .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
        .join(" ")
}

function normalizeRepoPath(value: string): string {
    return value
        .replaceAll("\\", "/")
        .replace(/^\.\//, "")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
}

function normalizeDocId(value: string): string {
    return normalizeRepoPath(value).replace(/\.(mdx|md)$/i, "")
}

function stripHashQuery(value: string): { path: string; suffix: string } {
    const boundary = value.search(/[?#]/)
    return boundary === -1
        ? { path: value, suffix: "" }
        : { path: value.slice(0, boundary), suffix: value.slice(boundary) }
}

function canonicalUrlForStem(stem: string): string {
    if (stem === "index") return "/"
    if (stem.endsWith("/index")) return `/${stem.slice(0, -"/index".length)}`
    return `/${stem}`
}

function frontmatterParts(content: string): {
    data: Record<string, unknown>
    body: string
    valid: boolean
} {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content)
    if (!match) return { data: {}, body: content, valid: true }
    try {
        const parsed: unknown = parseYaml(match[1] ?? "")
        return {
            data: isRecord(parsed) ? parsed : {},
            body: content.slice(match[0].length),
            valid: true,
        }
    } catch {
        return { data: {}, body: content.slice(match[0].length), valid: false }
    }
}

function withFrontmatter(data: Record<string, unknown>, body: string): string {
    const entries = Object.entries(data).filter(
        ([, value]) => value !== undefined,
    )
    if (entries.length === 0) return body.replace(/^\s+/, "")
    return `---\n${stringifyYaml(Object.fromEntries(entries))}---\n\n${body.replace(/^\s+/, "")}`
}

function mapOutsideFences(
    source: string,
    transform: (value: string) => string,
): string {
    const lines = source.split(/(?<=\n)/)
    let result = ""
    let normal = ""
    let fenced = ""
    let fenceMarker: string | null = null

    const flushNormal = () => {
        if (normal) result += transform(normal)
        normal = ""
    }
    const fenceStart = (line: string) => /^\s*(`{3,}|~{3,})/.exec(line)?.[1]

    for (const line of lines) {
        const marker = fenceStart(line)
        if (fenceMarker) {
            fenced += line
            if (
                marker?.startsWith(fenceMarker[0] ?? "") &&
                marker.length >= fenceMarker.length
            ) {
                result += fenced
                fenced = ""
                fenceMarker = null
            }
            continue
        }
        if (marker) {
            flushNormal()
            fenced = line
            fenceMarker = marker
            continue
        }
        normal += line
    }
    flushNormal()
    if (fenced) result += fenced
    return result
}

const ADMONITION_COMPONENTS: Record<string, string> = {
    note: "Note",
    tip: "Tip",
    info: "Info",
    important: "Warning",
    warning: "Warning",
    caution: "Warning",
    danger: "Danger",
    success: "Check",
}

function escapeAttribute(value: string): string {
    return value
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
}

function convertAdmonitions(source: string): string {
    const lines = source.split("\n")
    const output: string[] = []
    const stack: string[] = []
    let fenceMarker: string | null = null
    for (const line of lines) {
        const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
        if (fence) {
            if (!fenceMarker) fenceMarker = fence
            else if (
                fence.startsWith(fenceMarker[0] ?? "") &&
                fence.length >= fenceMarker.length
            )
                fenceMarker = null
            output.push(line)
            continue
        }
        if (fenceMarker) {
            output.push(line)
            continue
        }
        const open =
            /^\s*:{3,}(note|tip|info|important|warning|caution|danger|success)\b\s*(.*)$/i.exec(
                line,
            )
        if (open) {
            const kind = (open[1] ?? "note").toLowerCase()
            const component = ADMONITION_COMPONENTS[kind] ?? "Note"
            const title = (open[2] ?? "")
                .trim()
                .replace(/^\[(.*)\]$/, "$1")
                .trim()
            stack.push(component)
            output.push(
                title
                    ? `<${component} title="${escapeAttribute(title)}">`
                    : `<${component}>`,
            )
            continue
        }
        if (/^\s*:{3,}\s*$/.test(line) && stack.length > 0) {
            output.push(`</${stack.pop()}>`)
            continue
        }
        output.push(line)
    }
    while (stack.length > 0) output.push(`</${stack.pop()}>`)
    return output.join("\n")
}

function convertTabItems(source: string): string {
    return source
        .replace(/<TabItem\b([^>]*)>/g, (_match, attributes: string) => {
            const label = /\slabel=(["'])(.*?)\1/.exec(attributes)?.[2]
            let converted = attributes.replace(
                /\slabel=(["'])(.*?)\1/,
                (_attribute, quote: string, value: string) =>
                    ` title=${quote}${value}${quote}`,
            )
            if (label && !/\stitle=/.test(converted))
                converted = `${converted} title="${escapeAttribute(label)}"`
            return `<Tab${converted}>`
        })
        .replaceAll("</TabItem>", "</Tab>")
}

type PageInventoryEntry = {
    id: string
    sourcePath: string
    outputStem: string
    outputPath: string
    content: string
    frontmatter: Record<string, unknown>
    validFrontmatter: boolean
    position: number | null
    partial: boolean
}

type CategoryInfo = {
    label: string | null
    position: number | null
}

function categoryInfo(file: DocsSnapshotFile): CategoryInfo | null {
    if (file.kind !== "text") return null
    try {
        const parsed: unknown = JSON.parse(file.content)
        if (!isRecord(parsed)) return null
        return {
            label: typeof parsed.label === "string" ? parsed.label : null,
            position:
                typeof parsed.position === "number" ? parsed.position : null,
        }
    } catch {
        return null
    }
}

function reportDocusaurusFields(
    rawConfig: StaticJsObject,
): MigrationFieldReport[] {
    const fields: MigrationFieldReport[] = []
    const push = (
        path: string,
        disposition: MigrationFieldReport["disposition"],
        reason: string,
        suggestion?: string,
    ) =>
        fields.push({
            path,
            disposition,
            reason,
            ...(suggestion ? { suggestion } : {}),
        })
    for (const key of Object.keys(rawConfig)) {
        switch (key) {
            case "title":
                push(key, "supported", "Mapped to docs.json name.")
                break
            case "tagline":
                push(key, "adapted", "Mapped to the site description.")
                break
            case "favicon":
                push(key, "supported", "The static favicon asset is preserved.")
                break
            case "url":
            case "baseUrl":
                push(
                    key,
                    "adapted",
                    "Deployment-owned site addressing; internal documentation links are rebased to the Margin root.",
                )
                break
            case "themeConfig":
                push(
                    key,
                    "adapted",
                    "Navbar, footer, logo, and color-mode settings map to the nearest docs.json equivalents.",
                    "Review chrome links and visual differences after the first render.",
                )
                break
            case "presets":
                push(
                    key,
                    "adapted",
                    "The classic docs preset's content, sidebar path, and static assets are converted; Docusaurus theme runtime behavior is not carried over.",
                )
                break
            case "plugins":
                push(
                    key,
                    "adapted",
                    "Static client-side redirect configuration is converted when it is literal; executable plugin behavior is not carried over.",
                )
                break
            case "i18n":
                push(
                    key,
                    "ignored",
                    "Docusaurus locale build wiring is not converted.",
                    "Model additional languages explicitly in docs.json navigation if they are part of the documentation tree.",
                )
                break
            case "markdown":
            case "onBrokenLinks":
            case "onBrokenMarkdownLinks":
            case "future":
            case "organizationName":
            case "projectName":
            case "deploymentBranch":
            case "trailingSlash":
                push(
                    key,
                    key === "trailingSlash" ? "adapted" : "ignored",
                    key === "trailingSlash"
                        ? "Mapped to Margin's canonical trailing-slash setting when statically true."
                        : "Docusaurus build or repository-hosting setting with no Margin runtime equivalent.",
                )
                break
            default:
                push(
                    key,
                    "ignored",
                    "Unknown or Docusaurus-specific fields are tolerated but not converted.",
                )
        }
    }
    return fields
}

function findFirstObjectWithKey(
    value: StaticJsValue | undefined,
    key: string,
): StaticJsObject | null {
    if (Array.isArray(value)) {
        for (const entry of value) {
            const found = findFirstObjectWithKey(entry, key)
            if (found) return found
        }
        return null
    }
    if (!isStaticObject(value)) return null
    const direct = value[key]
    if (isStaticObject(direct)) return direct
    for (const entry of Object.values(value)) {
        const found = findFirstObjectWithKey(entry, key)
        if (found) return found
    }
    return null
}

function collectPluginRedirects(
    value: StaticJsValue | undefined,
    redirects: StaticJsObject[],
): void {
    if (Array.isArray(value)) {
        for (const entry of value) collectPluginRedirects(entry, redirects)
        return
    }
    if (!isStaticObject(value)) return
    const own = value.redirects
    if (Array.isArray(own)) {
        for (const entry of own)
            if (isStaticObject(entry)) redirects.push(entry)
    }
    for (const entry of Object.values(value))
        collectPluginRedirects(entry, redirects)
}

function extractPrimaryColor(css: string | null): string | null {
    if (!css) return null
    return (
        /--ifm-color-primary\s*:\s*(#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?)\b/.exec(
            css,
        )?.[1] ?? null
    )
}

export interface MigrateDocusaurusOptions {
    source: string
    out: string
    force?: boolean
    reportPath?: string
}

export async function migrateDocusaurus(
    options: MigrateDocusaurusOptions,
): Promise<DocusaurusMigrationReport> {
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

    let configFile: string | null = null
    let rawConfig: StaticJsObject | null = null
    for (const candidate of DOCUSAURUS_CONFIG_FILES) {
        const path = join(source, candidate)
        try {
            rawConfig = readStaticExportedObject(await readFile(path, "utf8"), [
                "config",
            ])
            if (rawConfig) {
                configFile = candidate
                break
            }
        } catch (error) {
            if (!isRecord(error) || error.code !== "ENOENT") throw error
        }
    }
    if (!rawConfig || !configFile)
        throw new Error(
            `no readable Docusaurus configuration found in ${source}`,
        )

    const diagnostics: Diagnostic[] = []
    const transformations = new Set<string>()
    const noteTransformation = (value: string) => transformations.add(value)

    const presetDocs = findFirstObjectWithKey(rawConfig.presets, "docs")
    const docsPath = normalizeRepoPath(staticString(presetDocs?.path) ?? "docs")
    const routeBasePathInput = staticString(presetDocs?.routeBasePath) ?? "docs"
    const routeBasePath =
        routeBasePathInput === "/" ? "" : normalizeRepoPath(routeBasePathInput)
    const routeUrlPrefix = routeBasePath ? `/${routeBasePath}` : ""
    const docsDir = resolve(source, docsPath)
    if (!isWithin(source, docsDir) || docsPath === "")
        throw new Error(`Docusaurus docs path escapes the source: ${docsPath}`)
    const docsInfo = await stat(docsDir).catch(() => null)
    if (!docsInfo?.isDirectory())
        throw new Error(`Docusaurus docs directory does not exist: ${docsDir}`)

    const sidebarPath = normalizeRepoPath(
        staticString(presetDocs?.sidebarPath) ?? "sidebars.js",
    )
    let sidebars: StaticJsObject | null = null
    try {
        sidebars = readStaticExportedObject(
            await readFile(resolve(source, sidebarPath), "utf8"),
            ["sidebars"],
        )
    } catch (error) {
        if (!isRecord(error) || error.code !== "ENOENT") throw error
    }
    if (sidebars)
        noteTransformation("Docusaurus sidebar items → docs.json navigation")
    else
        noteTransformation(
            "Docusaurus autogenerated filesystem ordering → docs.json navigation",
        )

    const staticDirectories = (
        Array.isArray(rawConfig.staticDirectories)
            ? rawConfig.staticDirectories.flatMap((entry) =>
                  typeof entry === "string" ? [entry] : [],
              )
            : ["static"]
    ).map(normalizeRepoPath)
    const docsSnapshot = await readDocsDir(docsDir)
    diagnostics.push(...docsSnapshot.diagnostics)

    const categories = new Map<string, CategoryInfo>()
    for (const file of docsSnapshot.files) {
        if (!/(^|\/)_category_\.json$/i.test(file.path)) continue
        const directory = file.path.slice(
            0,
            file.path.length - "/_category_.json".length,
        )
        const info = categoryInfo(file)
        if (info) categories.set(directory, info)
    }

    const pageInputs = docsSnapshot.files.filter(
        (file): file is Extract<DocsSnapshotFile, { kind: "text" }> =>
            file.kind === "text" && /\.(mdx|md)$/i.test(file.path),
    )
    const outputBySourceId = new Map<string, string>()
    const inventory: PageInventoryEntry[] = []
    const usedStems = new Set<string>()

    for (const file of pageInputs) {
        const id = normalizeDocId(file.path)
        const parts = frontmatterParts(file.content)
        const slug =
            typeof parts.data.slug === "string" ? parts.data.slug : null
        const partial = id.split("/").some((segment) => segment.startsWith("_"))
        let stem = id
        if (slug) {
            const slugPath = stripHashQuery(slug).path
            const rebased = slugPath.startsWith("/")
                ? normalizeRepoPath(slugPath).replace(/^docs\//, "")
                : posix.normalize(posix.join(posix.dirname(id), slugPath))
            const cleaned = normalizeRepoPath(rebased)
            stem = cleaned === "" ? "index" : cleaned
            if (
                stem === "." ||
                stem === ".." ||
                stem.startsWith("../") ||
                stem.split("/").some((segment) => segment === "..")
            ) {
                diagnostics.push({
                    code: "field_invalid",
                    severity: "warn",
                    message: `Docusaurus slug "${slug}" escapes the docs root; the filename path was used instead.`,
                    path: file.path,
                })
                stem = id
            }
        }
        if (usedStems.has(stem)) {
            diagnostics.push({
                code: "field_invalid",
                severity: "warn",
                message: `Docusaurus slug path "${stem}" collided with another page; the filename path was used instead.`,
                path: file.path,
            })
            stem = id
        }
        if (usedStems.has(stem)) {
            diagnostics.push({
                code: "field_invalid",
                severity: "warn",
                message: `Docusaurus page "${id}" collided with another output path and was skipped.`,
                path: file.path,
            })
            continue
        }
        usedStems.add(stem)
        outputBySourceId.set(id, stem)
        inventory.push({
            id,
            sourcePath: file.path,
            outputStem: stem,
            outputPath: `${stem}.mdx`,
            content: file.content,
            frontmatter: parts.data,
            validFrontmatter: parts.valid,
            position:
                typeof parts.data.sidebar_position === "number"
                    ? parts.data.sidebar_position
                    : null,
            partial,
        })
    }
    if (inventory.some((page) => page.outputStem !== page.id))
        noteTransformation(
            "Docusaurus slug frontmatter → canonical Margin page paths",
        )
    if (inventory.some((page) => !page.validFrontmatter))
        diagnostics.push({
            code: "field_invalid",
            severity: "warn",
            message:
                "One or more pages have invalid YAML frontmatter; the body was preserved without frontmatter rewriting.",
        })

    const explicitLabels = new Map<string, string>()
    const collectLabels = (items: StaticJsValue | undefined): void => {
        for (const item of staticArray(items)) {
            if (!isStaticObject(item)) continue
            if (
                item.type === "doc" &&
                typeof item.id === "string" &&
                typeof item.label === "string"
            )
                explicitLabels.set(normalizeDocId(item.id), item.label)
            collectLabels(item.items)
        }
    }
    for (const value of Object.values(sidebars ?? {})) collectLabels(value)

    const textById = new Map(inventory.map((page) => [page.id, page]))
    const convertedPartials = new Map<string, DocsSnapshotFile>()
    const partialNames = new Map<string, string>()
    const usedSnippetNames = new Set<string>()
    const convertingPartials = new Set<string>()

    const snippetNameFor = (id: string): string => {
        const existing = partialNames.get(id)
        if (existing) return existing
        const base = posix
            .basename(id)
            .replace(/\.(mdx|md)$/i, "")
            .replace(/^_+/, "")
            .replace(/[^A-Za-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .toLowerCase()
        let candidate = `snippets/${base || "partial"}.mdx`
        for (let index = 2; usedSnippetNames.has(candidate); index += 1)
            candidate = `snippets/${base || "partial"}-${index}.mdx`
        usedSnippetNames.add(candidate)
        partialNames.set(id, candidate)
        return candidate
    }

    const resolveDocsImport = (
        specifier: string,
        currentId: string,
    ): PageInventoryEntry | null => {
        const { path } = stripHashQuery(specifier)
        let candidate: string
        if (path.startsWith("@site/")) {
            candidate = normalizeRepoPath(path.slice("@site/".length)).replace(
                /^docs\//,
                "",
            )
        } else if (path.startsWith("/")) {
            candidate = normalizeRepoPath(path).replace(/^docs\//, "")
        } else if (path.startsWith(".")) {
            candidate = posix.normalize(
                posix.join(posix.dirname(currentId), path),
            )
        } else return null
        candidate = normalizeDocId(candidate)
        return (
            textById.get(candidate) ??
            textById.get(`${candidate}/index`) ??
            null
        )
    }

    const transformMarkdown = (page: PageInventoryEntry): string => {
        let body = frontmatterParts(page.content).body

        const rewriteImports = (input: string): string =>
            mapOutsideFences(input, (outside) =>
                outside.replace(
                    /^[^\S\n]*import\s+(.+?)\s+from\s+["']([^"']+)["'];?[^\S\n]*$/gm,
                    (line, clause: string, specifier: string) => {
                        if (
                            specifier === "@theme/Tabs" ||
                            specifier === "@theme/TabItem"
                        ) {
                            noteTransformation(
                                "Docusaurus theme Tabs imports removed",
                            )
                            return ""
                        }
                        const target = resolveDocsImport(specifier, page.id)
                        if (!target) return line
                        if (convertingPartials.has(target.id)) return ""
                        const outputPath = snippetNameFor(target.id)
                        if (!convertedPartials.has(outputPath)) {
                            convertingPartials.add(target.id)
                            convertedPartials.set(outputPath, {
                                path: outputPath,
                                kind: "text",
                                content: transformMarkdown(target),
                            })
                            convertingPartials.delete(target.id)
                        }
                        noteTransformation(
                            "Docusaurus Markdown partials → Margin snippets",
                        )
                        return `import ${clause} from ${JSON.stringify(`/${outputPath}`)};`
                    },
                ),
            )

        body = rewriteImports(body)
        body = mapOutsideFences(body, (outside) =>
            outside
                .replace(
                    /require\(\s*["'](?:@site\/)?static\/([^"']+)["']\s*\)(?:\.default)?/g,
                    '"/$1"',
                )
                .replace(/useBaseUrl\(\s*["']\/([^"']+)["']\s*\)/g, '"/$1"'),
        )
        body = convertAdmonitions(body)
        body = mapOutsideFences(body, convertTabItems)
        body = mapOutsideFences(body, (outside) => {
            const rewriteTarget = (target: string): string => {
                if (
                    /^[a-z][a-z0-9+.-]*:/i.test(target) ||
                    target.startsWith("#")
                )
                    return target
                const { path, suffix } = stripHashQuery(target)
                const lookup = (id: string): string | null => {
                    const normalized = normalizeDocId(id)
                    const stem =
                        outputBySourceId.get(normalized) ??
                        outputBySourceId.get(`${normalized}/index`)
                    return stem ? `${canonicalUrlForStem(stem)}${suffix}` : null
                }
                if (routeUrlPrefix && path.startsWith(`${routeUrlPrefix}/`))
                    return (
                        lookup(path.slice(routeUrlPrefix.length + 1)) ?? target
                    )
                if (routeUrlPrefix && path === routeUrlPrefix)
                    return `/${suffix}`
                if (/\.(mdx|md)$/i.test(path) && path.startsWith("/"))
                    return lookup(path.slice(1)) ?? target
                if (path.startsWith("@site/docs/"))
                    return lookup(path.slice("@site/docs/".length)) ?? target
                if (path.startsWith("."))
                    return (
                        lookup(posix.join(posix.dirname(page.id), path)) ??
                        target
                    )
                return target
            }
            return outside
                .replace(
                    /(\]\()([^\s)]+)((?:\s+[^)]*)?\))/g,
                    (_match, prefix: string, target: string, suffix: string) =>
                        `${prefix}${rewriteTarget(target)}${suffix}`,
                )
                .replace(
                    /\b(?:href|to)=(["'])((?:(?!\1).)*?)\1/g,
                    (match, quote: string, target: string) => {
                        const rewritten = rewriteTarget(target)
                        return rewritten === target
                            ? match
                            : `${match.startsWith("href") ? "href" : "to"}=${quote}${rewritten}${quote}`
                    },
                )
        })
        return body
    }

    const pages: DocsSnapshotFile[] = []
    for (const page of inventory) {
        if (page.partial) continue
        const frontmatter = { ...page.frontmatter }
        delete frontmatter.slug
        delete frontmatter.layout
        delete frontmatter.displayed_sidebar
        delete frontmatter.pagination_next
        delete frontmatter.pagination_prev
        delete frontmatter.hide_table_of_contents
        delete frontmatter.hide_title
        if (typeof frontmatter.sidebar_label === "string") {
            frontmatter.sidebarTitle = frontmatter.sidebar_label
            delete frontmatter.sidebar_label
            noteTransformation("sidebar_label frontmatter → sidebarTitle")
        }
        const explicitLabel = explicitLabels.get(page.id)
        if (typeof frontmatter.sidebarTitle !== "string" && explicitLabel)
            frontmatter.sidebarTitle = explicitLabel
        if (
            typeof frontmatter.image === "string" &&
            frontmatter.ogImage === undefined
        ) {
            frontmatter.ogImage = frontmatter.image
            delete frontmatter.image
            noteTransformation("Docusaurus page image frontmatter → ogImage")
        }
        if (frontmatter.draft === true || frontmatter.unlisted === true) {
            frontmatter.hidden = true
            delete frontmatter.draft
            delete frontmatter.unlisted
            noteTransformation("Docusaurus draft/unlisted pages → hidden pages")
        }
        delete frontmatter.custom_edit_url
        const transformedBody = transformMarkdown(page)
        if (transformedBody !== frontmatterParts(page.content).body) {
            if (
                /<(?:Note|Info|Tip|Warning|Danger|Check)\b/.test(
                    transformedBody,
                )
            )
                noteTransformation(
                    "Docusaurus admonitions → Margin callout components",
                )
            if (/<Tab\b/.test(transformedBody))
                noteTransformation(
                    "Docusaurus TabItem components → Margin Tab components",
                )
            noteTransformation(
                `Docusaurus ${routeUrlPrefix || "/"} links → Margin root-relative links`,
            )
        }
        pages.push({
            path: page.outputPath,
            kind: "text",
            content: withFrontmatter(frontmatter, transformedBody),
        })
    }
    pages.push(...convertedPartials.values())

    const categoryLabel = (directory: string): string => {
        const configured = categories.get(directory)?.label
        if (configured) return configured
        const leaf = directory.split("/").at(-1) ?? directory
        return humanize(leaf)
    }

    const pageAt = (id: string): PageInventoryEntry | null =>
        inventory.find(
            (page) =>
                !page.partial &&
                (page.id === normalizeDocId(id) ||
                    page.id === `${normalizeDocId(id)}/index`),
        ) ?? null

    const buildAutogenerated = (directoryInput: string): PageRef[] => {
        const directory = normalizeRepoPath(directoryInput)
        const candidates: Array<{
            sort: number
            name: string
            entry: PageRef
        }> = []
        for (const page of inventory) {
            if (page.partial || posix.dirname(page.id) !== directory) continue
            candidates.push({
                sort: page.position ?? Number.MAX_SAFE_INTEGER / 2,
                name: page.id,
                entry: page.outputStem,
            })
        }
        const childDirectories = new Set<string>()
        for (const page of inventory) {
            if (page.partial) continue
            const prefix = directory ? `${directory}/` : ""
            if (!page.id.startsWith(prefix)) continue
            const rest = page.id.slice(prefix.length)
            const first = rest.split("/")[0]
            if (!first || first === rest) continue
            childDirectories.add(`${prefix}${first}`)
        }
        for (const child of [...childDirectories].sort()) {
            const pagesInChild = buildAutogenerated(child)
            if (pagesInChild.length === 0) continue
            const indexPage =
                pageAt(`${child}/index`) ??
                pageAt(`${child}/${child.split("/").at(-1)}`)
            const info = categories.get(child)
            const groupedPages = indexPage
                ? pagesInChild.filter((page) => page !== indexPage.outputStem)
                : pagesInChild
            if (groupedPages.length === 0 && !indexPage) continue
            const group: GroupNode = {
                group: categoryLabel(child),
                pages: groupedPages,
                ...(indexPage ? { root: indexPage.outputStem } : {}),
            }
            candidates.push({
                sort: info?.position ?? Number.MAX_SAFE_INTEGER / 2,
                name: child,
                entry: group,
            })
        }
        return candidates
            .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name))
            .map((candidate) => candidate.entry)
    }

    const convertSidebarItems = (
        itemsInput: StaticJsValue | undefined,
    ): PageRef[] => {
        const entries: PageRef[] = []
        for (const item of staticArray(itemsInput)) {
            if (typeof item === "string") {
                const page = pageAt(item)
                if (page) entries.push(page.outputStem)
                continue
            }
            if (!isStaticObject(item)) continue
            const type = staticString(item.type)
            if (type === "doc" && typeof item.id === "string") {
                const page = pageAt(item.id)
                if (page) entries.push(page.outputStem)
                continue
            }
            if (type === "category") {
                const children = convertSidebarItems(item.items)
                if (children.length === 0) continue
                const label = staticString(item.label) ?? "Documentation"
                let root: string | null = null
                const link = isStaticObject(item.link) ? item.link : null
                if (link?.type === "doc" && typeof link.id === "string")
                    root = pageAt(link.id)?.outputStem ?? null
                const group: GroupNode = {
                    group: label,
                    pages: children,
                    ...(root ? { root } : {}),
                    ...(item.collapsed === false ? { expanded: true } : {}),
                }
                entries.push(group)
                continue
            }
            if (type === "autogenerated" && typeof item.dirName === "string") {
                entries.push(...buildAutogenerated(item.dirName))
                continue
            }
            if (type === "link") {
                noteTransformation(
                    "Docusaurus sidebar link items omitted from docs navigation",
                )
            }
        }
        return entries
    }

    const sidebarEntries = Object.entries(sidebars ?? {})
    let navigation: Record<string, unknown>
    if (sidebarEntries.length > 0) {
        if (sidebarEntries.length === 1) {
            const first = sidebarEntries[0]
            navigation = { pages: convertSidebarItems(first?.[1]) }
        } else {
            navigation = {
                tabs: sidebarEntries.flatMap(([name, items]) => {
                    const pagesForTab = convertSidebarItems(items)
                    return pagesForTab.length > 0
                        ? [{ tab: humanize(name), pages: pagesForTab }]
                        : []
                }),
            }
        }
    } else {
        navigation = { pages: buildAutogenerated(".") }
    }

    const staticSnapshots: DocsSnapshotFile[] = []
    const staticPublicFiles = new Set<string>()
    for (const directory of staticDirectories) {
        if (!directory) continue
        const absolute = resolve(source, directory)
        if (!isWithin(source, absolute)) continue
        const info = await stat(absolute).catch(() => null)
        if (!info?.isDirectory()) continue
        const snapshot = await readDocsDir(absolute)
        diagnostics.push(...snapshot.diagnostics)
        for (const file of snapshot.files) {
            staticPublicFiles.add(file.path)
            staticSnapshots.push(file)
        }
    }
    if (staticSnapshots.length > 0)
        noteTransformation("Docusaurus static/ assets → Margin root assets")

    const themeConfig = isStaticObject(rawConfig.themeConfig)
        ? rawConfig.themeConfig
        : null
    const navbarConfig =
        themeConfig && isStaticObject(themeConfig.navbar)
            ? themeConfig.navbar
            : null
    const footerConfig =
        themeConfig && isStaticObject(themeConfig.footer)
            ? themeConfig.footer
            : null

    const staticAssetPath = (value: string): string => {
        const normalized = normalizeRepoPath(
            value.replace(/^@site\/static\//, ""),
        )
        return `/${normalized}`
    }

    const rewriteNavigationHref = (value: string): string => {
        if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("#"))
            return value
        const { path, suffix } = stripHashQuery(value)
        if (
            routeUrlPrefix &&
            (path === routeUrlPrefix || path === `${routeUrlPrefix}/`)
        )
            return `/${suffix}`
        if (routeUrlPrefix && path.startsWith(`${routeUrlPrefix}/`)) {
            const id = normalizeDocId(path.slice(routeUrlPrefix.length + 1))
            const stem =
                outputBySourceId.get(id) ?? outputBySourceId.get(`${id}/index`)
            if (stem) return `${canonicalUrlForStem(stem)}${suffix}`
            return `/${normalizeRepoPath(path.slice(routeUrlPrefix.length + 1))}${suffix}`
        }
        if (path.startsWith("/")) {
            const staticPath = normalizeRepoPath(path)
            if (staticPublicFiles.has(staticPath))
                return `/${staticPath}${suffix}`
            const base = staticString(rawConfig.url)
            if (base) return new URL(`${path}${suffix}`, base).toString()
        }
        return value
    }

    const navbarLinks: Array<Record<string, string>> = []
    const pushNavbarItem = (item: StaticJsValue | undefined): void => {
        if (!isStaticObject(item)) return
        if (Array.isArray(item.items)) {
            for (const child of item.items) pushNavbarItem(child)
            return
        }
        const label = staticString(item.label)
        const hrefValue = (() => {
            if (item.type === "doc" && typeof item.docId === "string") {
                const stem = outputBySourceId.get(normalizeDocId(item.docId))
                return stem ? canonicalUrlForStem(stem) : null
            }
            const direct = staticString(item.to) ?? staticString(item.href)
            return direct ? rewriteNavigationHref(direct) : null
        })()
        if (label && hrefValue) navbarLinks.push({ label, href: hrefValue })
    }
    for (const item of staticArray(navbarConfig?.items)) pushNavbarItem(item)

    const footerLinks = staticArray(footerConfig?.links).flatMap((column) => {
        if (!isStaticObject(column)) return []
        const header = staticString(column.title)
        const items = staticArray(column.items).flatMap((item) => {
            if (!isStaticObject(item)) return []
            const label = staticString(item.label)
            const hrefValue = staticString(item.href) ?? staticString(item.to)
            if (!label || !hrefValue) return []
            return [{ label, href: rewriteNavigationHref(hrefValue) }]
        })
        return header && items.length > 0 ? [{ header, items }] : []
    })

    let customCss: string | null = null
    const themeOptions = findFirstObjectWithKey(rawConfig.presets, "theme")
    const customCssValue = themeOptions?.customCss
    const customCssPaths = [
        ...(typeof customCssValue === "string" ? [customCssValue] : []),
        ...staticArray(customCssValue).flatMap((entry) =>
            typeof entry === "string" ? [entry] : [],
        ),
    ]
    for (const path of customCssPaths) {
        const normalized = normalizeRepoPath(path)
        if (!normalized || normalized.includes("..")) continue
        try {
            customCss = await readFile(resolve(source, normalized), "utf8")
            break
        } catch (error) {
            if (!isRecord(error) || error.code !== "ENOENT") throw error
        }
    }
    const primaryColor = extractPrimaryColor(customCss)

    const redirects: Array<Record<string, unknown>> = []
    const redirectSources = new Set<string>()
    const addRedirect = (
        sourcePath: string,
        destination: string,
        permanent = true,
    ) => {
        if (!sourcePath.startsWith("/") || redirectSources.has(sourcePath))
            return
        redirectSources.add(sourcePath)
        redirects.push({ source: sourcePath, destination, permanent })
    }
    const pluginRedirects: StaticJsObject[] = []
    collectPluginRedirects(rawConfig.plugins, pluginRedirects)
    for (const redirect of pluginRedirects) {
        const to = staticString(redirect.to)
        if (!to) continue
        const destination = rewriteNavigationHref(to)
        const from = redirect.from
        const sources = [
            ...(typeof from === "string" ? [from] : []),
            ...staticArray(from).flatMap((entry) =>
                typeof entry === "string" ? [entry] : [],
            ),
        ]
        for (const fromPath of sources) addRedirect(fromPath, destination)
        if (sources.length > 0)
            noteTransformation(
                "Docusaurus client redirects → docs.json redirects",
            )
    }
    for (const page of inventory) {
        if (page.partial) continue
        const canonical = canonicalUrlForStem(page.outputStem)
        const stem = page.outputStem === "index" ? "" : page.outputStem
        if (routeUrlPrefix) {
            const sourcePath = `${routeUrlPrefix}${stem ? `/${stem}` : ""}`
            if (sourcePath !== canonical) addRedirect(sourcePath, canonical)
        }
    }
    noteTransformation(
        `Docusaurus ${routeUrlPrefix || "/"} URLs → redirects into Margin root pages`,
    )

    const colorMode =
        themeConfig && isStaticObject(themeConfig.colorMode)
            ? themeConfig.colorMode
            : null
    const appearanceMode = staticString(colorMode?.defaultMode)
    const navbarLogo =
        navbarConfig && isStaticObject(navbarConfig.logo)
            ? navbarConfig.logo
            : null
    const logoSource =
        staticString(navbarLogo?.src) ??
        (navbarLogo && isStaticObject(navbarLogo.src)
            ? staticString(navbarLogo.src.light)
            : null)
    const title = staticString(rawConfig.title)
    const tagline = staticString(rawConfig.tagline)
    const favicon = staticString(rawConfig.favicon)
    const docsJson: Record<string, unknown> = {
        ...(title ? { name: title } : {}),
        ...(tagline ? { description: tagline } : {}),
        ...(logoSource ? { logo: staticAssetPath(logoSource) } : {}),
        ...(favicon ? { favicon: staticAssetPath(favicon) } : {}),
        ...(primaryColor ? { colors: { primary: primaryColor } } : {}),
        ...(appearanceMode === "light" || appearanceMode === "dark"
            ? {
                  appearance: {
                      default: appearanceMode,
                      ...(colorMode?.respectPrefersColorScheme === false
                          ? { strict: true }
                          : {}),
                  },
              }
            : {}),
        ...(navbarLinks.length > 0 ? { navbar: { links: navbarLinks } } : {}),
        ...(footerLinks.length > 0 ? { footer: { links: footerLinks } } : {}),
        navigation,
        ...(redirects.length > 0 ? { redirects } : {}),
        ...(rawConfig.trailingSlash === true
            ? { seo: { trailingSlash: true } }
            : {}),
    }

    const passthroughFiles: DocsSnapshotFile[] = []
    for (const file of docsSnapshot.files) {
        if (/\.(mdx|md)$/i.test(file.path)) continue
        if (/_category_\.json$/i.test(file.path)) continue
        if (
            file.path.split("/").some((segment) => segment.startsWith("_")) &&
            !/\.(png|jpe?g|svg|webp|gif|ico)$/i.test(file.path)
        )
            continue
        passthroughFiles.push(file)
    }

    const outputFiles: DocsSnapshotFile[] = [
        {
            path: "docs.json",
            kind: "text",
            content: `${JSON.stringify(docsJson, null, 2)}\n`,
        },
        ...pages,
        ...passthroughFiles,
        ...staticSnapshots,
    ]

    const compiled = await compileDocs(outputFiles)
    const fields = reportDocusaurusFields(rawConfig)
    const generatedAt = new Date().toISOString()
    if (!compiled.ok) {
        return docusaurusMigrationReportSchema.parse({
            version: 1,
            platform: "docusaurus",
            status: "failed",
            source,
            out,
            generatedAt,
            files: { copied: 0 },
            transformations: [...transformations].sort(),
            config: { file: configFile, legacyMintJson: false, fields },
            pages: { count: 0 },
            diagnostics,
            violations: violationsOf(compiled.violations),
        })
    }

    await prepareOutputDir(out, options.force === true)
    const copied = await writeSnapshot(outputFiles, out)
    return docusaurusMigrationReportSchema.parse({
        version: 1,
        platform: "docusaurus",
        status: "passed",
        source,
        out,
        generatedAt,
        files: { copied },
        transformations: [...transformations].sort(),
        config: { file: configFile, legacyMintJson: false, fields },
        pages: { count: compiled.pages.length },
        diagnostics: [...diagnostics, ...compiled.diagnostics],
        violations: [],
    })
}
