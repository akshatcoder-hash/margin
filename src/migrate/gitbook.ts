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
    sep,
} from "node:path"
import { parse as parseYaml, stringify as stringifyYaml } from "yaml"
import { z } from "zod"
import {
    compileDocs,
    type DocsSnapshotFile,
    type DocsViolation,
} from "../ingest"
import {
    ALLOWED_MDX_COMPONENTS,
    type Diagnostic,
    type GroupNode,
    type PageRef,
} from "../types/docs"
import {
    type MigrationFieldReport,
    type MigrationReport,
    migrationReportSchema,
} from "./mintlify"

const MARKDOWN = /\.(md|mdx)$/i
const TEXT = /\.(mdx|md|json|ya?ml|css)$/i
const SNIPPET_SCRIPT = /^snippets\/.*\.(js|jsx|ts|tsx)$/i
const MARGIN_ADMITTED =
    /^(?:snippets\/.*\.(?:js|jsx|ts|tsx)|.*\.(?:mdx|md|json|ya?ml|css|png|jpe?g|svg|webp|gif|ico|woff2?|mp4|webm|mov))$/i
const GITBOOK_ASSET = /\.(png|jpe?g|svg|webp|gif|ico|mp4|webm|mov)$/i

const gitbookConfigSchema = z
    .object({
        root: z.string().optional(),
        structure: z
            .object({
                readme: z.string().optional(),
                summary: z.string().optional(),
            })
            .passthrough()
            .optional(),
        redirects: z.record(z.string(), z.string()).optional(),
    })
    .passthrough()

const gitbookSiteSchema = z
    .object({
        site: z
            .object({
                title: z.string().optional(),
            })
            .passthrough()
            .optional(),
    })
    .passthrough()

type GitbookConfig = z.infer<typeof gitbookConfigSchema>

export type GitBookSource = {
    root: string
    contentRoot: string
    configFile: ".gitbook.yaml" | ".gitbook.yml" | "SUMMARY.md"
    configPath: string | null
    readmePath: string
    summaryPath: string
    config: GitbookConfig | null
    pageCount: number
    reasons: string[]
    warnings: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizePath(value: string): string {
    return value
        .replaceAll("\\", "/")
        .replace(/^\.\//, "")
        .replace(/^\/+|\/+$/g, "")
}

function pathKey(value: string): string {
    return normalizePath(value).toLowerCase()
}

function isWithin(parent: string, child: string): boolean {
    const rel = relative(parent, child)
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

async function fileExists(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile()
    } catch {
        return false
    }
}

async function readYamlFile(path: string): Promise<unknown> {
    try {
        return parseYaml(await readFile(path, "utf8"))
    } catch (error) {
        throw new Error(
            `${path} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
        )
    }
}

async function countMarkdownPages(root: string): Promise<number> {
    let count = 0
    const pending = [root]
    for (let current = pending.pop(); current; current = pending.pop()) {
        for (const entry of await readdir(current, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (entry.name === "node_modules" || entry.name.startsWith("."))
                    continue
                pending.push(join(current, entry.name))
                continue
            }
            if (entry.isFile() && MARKDOWN.test(entry.name)) count += 1
        }
    }
    return count
}

function validateConfigRelativePath(value: string, field: string): string {
    const normalized = normalizePath(value)
    if (
        isAbsolute(value) ||
        normalized.split("/").includes("..") ||
        normalized.length === 0
    )
        throw new Error(
            `.gitbook.yaml ${field} must stay inside the documentation root: ${value}`,
        )
    return normalized
}

/** Inspect one candidate GitBook space root. `.gitbook.yaml` is authoritative
 * when present; a Summary-shaped SUMMARY.md is enough for modern Git Sync
 * repositories that omit the optional config file. */
export async function inspectGitBookSource(
    root: string,
): Promise<GitBookSource | null> {
    const absoluteRoot = resolve(root)
    let configPath: string | null = null
    let configFile: GitBookSource["configFile"] = "SUMMARY.md"
    for (const candidate of [".gitbook.yaml", ".gitbook.yml"] as const) {
        const full = join(absoluteRoot, candidate)
        if (await fileExists(full)) {
            configPath = full
            configFile = candidate
            break
        }
    }

    let config: GitbookConfig | null = null
    if (configPath) {
        const parsed = gitbookConfigSchema.safeParse(
            await readYamlFile(configPath),
        )
        if (!parsed.success)
            throw new Error(
                `${configPath} must contain a GitBook configuration object.`,
            )
        config = parsed.data
    }

    const configuredRoot = config?.root ?? "./"
    if (
        isAbsolute(configuredRoot) ||
        normalizePath(configuredRoot).split("/").includes("..")
    )
        throw new Error(`.gitbook.yaml root must stay inside ${absoluteRoot}.`)
    const contentRoot = resolve(absoluteRoot, configuredRoot)

    const readmePath = validateConfigRelativePath(
        config?.structure?.readme ?? "README.md",
        "structure.readme",
    )
    const summaryPath = validateConfigRelativePath(
        config?.structure?.summary ?? "SUMMARY.md",
        "structure.summary",
    )
    const summaryExists = await fileExists(join(contentRoot, summaryPath))
    if (!configPath && !summaryExists) return null

    const pageCount = await countMarkdownPages(contentRoot)
    const warnings: string[] = []
    if (!summaryExists)
        warnings.push(
            "No SUMMARY.md was found; navigation will be inferred from the file tree.",
        )
    if (pageCount === 0)
        warnings.push(
            "No Markdown pages were found; the migration pipeline will decide whether the source is valid.",
        )

    return {
        root: absoluteRoot,
        contentRoot,
        configFile: configPath ? configFile : "SUMMARY.md",
        configPath,
        readmePath,
        summaryPath,
        config,
        pageCount,
        reasons: [
            configPath ? `${configFile} is present` : "SUMMARY.md is present",
            ...(summaryExists
                ? ["GitBook SUMMARY.md navigation is present"]
                : []),
            ...(pageCount > 0
                ? [
                      `${pageCount} Markdown/MDX page${pageCount === 1 ? "" : "s"} found`,
                  ]
                : []),
        ],
        warnings,
    }
}

type SourceFile = {
    path: string
    full: string
    text: boolean
}

async function listSourceFiles(root: string): Promise<SourceFile[]> {
    const files: SourceFile[] = []
    async function walk(directory: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const full = join(directory, entry.name)
            if (entry.isDirectory()) {
                if (
                    entry.name === "node_modules" ||
                    (entry.name.startsWith(".") && entry.name !== ".gitbook")
                )
                    continue
                await walk(full)
                continue
            }
            if (!entry.isFile() || entry.name.startsWith(".")) continue
            const path = relative(root, full).split(sep).join("/")
            files.push({
                path,
                full,
                text: TEXT.test(entry.name) || SNIPPET_SCRIPT.test(path),
            })
        }
    }
    await walk(root)
    return files.sort((a, b) => a.path.localeCompare(b.path))
}

function decodePathComponent(value: string): string {
    try {
        return decodeURIComponent(value)
    } catch {
        return value
    }
}

function encodeUrlPath(value: string): string {
    return value
        .split("/")
        .map((segment) => encodeURIComponent(decodePathComponent(segment)))
        .join("/")
}

function splitUrlSuffix(value: string): { pathname: string; suffix: string } {
    const match = /^([^?#]*)([?#].*)?$/.exec(value)
    return {
        pathname: match?.[1] ?? value,
        suffix: match?.[2] ?? "",
    }
}

function outputStem(path: string): string {
    return path.replace(/\.(mdx|md)$/i, "")
}

function servedPathForStem(stem: string): string {
    if (stem === "index") return "/"
    const withoutIndex = stem.endsWith("/index")
        ? stem.slice(0, -"/index".length)
        : stem
    return `/${withoutIndex}`
}

function humanize(value: string): string {
    return value
        .replace(/\.(mdx|md)$/i, "")
        .split(/[-_]+/)
        .filter(Boolean)
        .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
        .join(" ")
}

function parseTagAttributes(input: string): Record<string, string> {
    const attributes: Record<string, string> = {}
    const pattern = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g
    for (const match of input.matchAll(pattern)) {
        const key = match[1]
        const value = match[2] ?? match[3] ?? match[4]
        if (key && value !== undefined) attributes[key] = value
    }
    const positional = /^\s*["']([^"']+)["']\s*$/.exec(input.trim())
    if (positional?.[1] && !("src" in attributes) && !("url" in attributes))
        attributes.src = positional[1]
    return attributes
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function replaceContainer(
    source: string,
    tag: string,
    render: (attributes: string, body: string) => string,
): string {
    const pattern = new RegExp(
        `{%\\s*${escapeRegExp(tag)}(?=[\\s%])([\\s\\S]*?)%}([\\s\\S]*?){%\\s*end${escapeRegExp(tag)}\\s*%}`,
        "gi",
    )
    let current = source
    for (let iteration = 0; iteration < 20; iteration += 1) {
        const next = current.replace(
            pattern,
            (_whole: string, attributes: string, body: string) =>
                render(attributes, body),
        )
        if (next === current) return current
        current = next
    }
    return current
}

function replaceSelfClosing(
    source: string,
    tag: string,
    render: (attributes: string) => string,
): string {
    const pattern = new RegExp(
        `{%\\s*${escapeRegExp(tag)}(?=[\\s%])([\\s\\S]*?)%}`,
        "gi",
    )
    return source.replace(pattern, (_whole: string, attributes: string) =>
        render(attributes),
    )
}

function maskCodeFences(source: string): {
    source: string
    blocks: string[]
} {
    const lines = source.split(/(?<=\n)/)
    const output: string[] = []
    const blocks: string[] = []
    let index = 0
    while (index < lines.length) {
        const opening = /^(\s*)(`{3,}|~{3,})/.exec(lines[index] ?? "")
        if (!opening) {
            output.push(lines[index] ?? "")
            index += 1
            continue
        }
        const fence = opening[2] ?? "```"
        const marker = fence[0] ?? "`"
        const size = fence.length
        const block = [lines[index] ?? ""]
        index += 1
        while (index < lines.length) {
            block.push(lines[index] ?? "")
            const closing = new RegExp(`^\\s*\\${marker}{${size},}\\s*$`).test(
                lines[index] ?? "",
            )
            index += 1
            if (closing) break
        }
        const token = `MARGIN_GITBOOK_CODE_BLOCK_${blocks.length}`
        blocks.push(block.join(""))
        output.push(`${token}\n`)
    }
    return { source: output.join(""), blocks }
}

function maskInlineCode(source: string, blocks: string[]): string {
    return source.replace(/(`+)([^`\n]+?)\1/g, (whole: string) => {
        const token = `MARGIN_GITBOOK_CODE_BLOCK_${blocks.length}`
        blocks.push(whole)
        return token
    })
}

function unmaskCodeFences(source: string, blocks: string[]): string {
    return source.replace(
        /MARGIN_GITBOOK_CODE_BLOCK_(\d+)\n?/g,
        (_whole, index) => blocks[Number(index)] ?? "",
    )
}

function stripMarkdownInline(value: string): string {
    return value
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[*_`]/g, "")
        .replace(/\s+/g, " ")
        .trim()
}

function jsxTextAttribute(value: string): string {
    return JSON.stringify(value)
}

function cardMarkup(input: {
    title: string
    href: string
    body?: string
}): string {
    const title = jsxTextAttribute(input.title || "Open link")
    const href = jsxTextAttribute(input.href)
    const body = input.body?.trim()
    if (!body) return `\n<Card title=${title} href=${href} />\n`
    return `\n<Card title=${title} href=${href}>\n\n${body}\n\n</Card>\n`
}

function firstHeading(body: string): { title: string | null; body: string } {
    const match = /(^|\n)#{2,4}\s+([^\n]+)\n?/.exec(body)
    if (!match || match.index > 2) return { title: null, body }
    const title = stripMarkdownInline(match[2] ?? "")
    return {
        title: title || null,
        body: `${body.slice(0, match.index)}${body.slice(match.index + match[0].length)}`,
    }
}

function tagsExpression(value: string | undefined): string | null {
    if (!value) return null
    const tags = value
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean)
    if (tags.length === 0) return null
    return ` tags={[${tags.map((tag) => JSON.stringify(tag)).join(",")}]}`
}

const HTML_TAGS: ReadonlySet<string> = new Set([
    "a",
    "abbr",
    "b",
    "blockquote",
    "br",
    "button",
    "caption",
    "cite",
    "code",
    "col",
    "colgroup",
    "dd",
    "details",
    "div",
    "dl",
    "dt",
    "em",
    "figcaption",
    "figure",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "input",
    "kbd",
    "label",
    "li",
    "mark",
    "ol",
    "option",
    "p",
    "picture",
    "pre",
    "s",
    "select",
    "small",
    "source",
    "span",
    "strong",
    "sub",
    "summary",
    "sup",
    "svg",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
    "video",
    "circle",
    "clipPath",
    "defs",
    "ellipse",
    "g",
    "line",
    "linearGradient",
    "path",
    "polygon",
    "polyline",
    "radialGradient",
    "rect",
    "stop",
    "text",
    "use",
])
const COMPONENT_TAGS: ReadonlySet<string> = new Set(ALLOWED_MDX_COMPONENTS)

/** GitBook markdown is not MDX: authors use angle brackets for URLs and
 * placeholders (`<NANOS_VERSION>`, `<image_path>`). Keep real HTML/converted
 * components, and escape every other JSX-looking token so prose compiles as
 * text instead of being parsed as a broken element. */
function escapeInvalidJsxLikeText(source: string): string {
    let output = ""
    let cursor = 0
    while (cursor < source.length) {
        const start = source.indexOf("<", cursor)
        if (start === -1) {
            output += source.slice(cursor)
            break
        }
        output += source.slice(cursor, start)
        if (!/[A-Za-z/]/.test(source[start + 1] ?? "")) {
            output += "<"
            cursor = start + 1
            continue
        }
        const end = source.indexOf(">", start + 1)
        if (end === -1 || end - start > 500) {
            output += "&lt;"
            cursor = start + 1
            continue
        }
        const token = source.slice(start + 1, end)
        const match = /^\/?\s*([A-Za-z][A-Za-z0-9_.:-]*)/.exec(token)
        const name = match?.[1] ?? ""
        const rootName = name.split(".")[0] ?? name
        const valid =
            COMPONENT_TAGS.has(rootName) ||
            HTML_TAGS.has(name) ||
            HTML_TAGS.has(rootName)
        output += valid ? source.slice(start, end + 1) : "&lt;"
        cursor = valid ? end + 1 : start + 1
    }
    return output
}

function splitLeadingTitle(markdown: string): {
    title: string | null
    body: string
} {
    const atx = /^\s*#\s+([^\n]+?)(?:\s+#+)?\s*(?:\r?\n|$)/.exec(markdown)
    const setext = /^\s*([^\n#][^\n]*?)\s*\r?\n={3,}\s*(?:\r?\n|$)/.exec(
        markdown,
    )
    const match =
        atx && setext
            ? atx.index <= setext.index
                ? atx
                : setext
            : (atx ?? setext)
    if (!match) return { title: null, body: markdown }
    const title = stripMarkdownInline(match[1] ?? "")
    return {
        title: title || null,
        body: markdown.slice(match[0].length),
    }
}

type ConversionContext = {
    rewriteUrl: (value: string, fromPath: string) => string
    includeText: (value: string) => string | null
    variables: Record<string, string>
    pageVariables: Record<string, string>
    noteTransformation: (value: string) => void
    warn: (message: string, path?: string) => void
    pagePath: string
}

function transformGitBookBlocks(
    markdown: string,
    context: ConversionContext,
): string {
    const masked = maskCodeFences(markdown)
    let source = maskInlineCode(masked.source, masked.blocks)

    source = replaceSelfClosing(source, "include", (rawAttributes) => {
        const attributes = parseTagAttributes(rawAttributes)
        const target = attributes.src ?? attributes.file ?? attributes.url ?? ""
        const included = target ? context.includeText(target) : null
        if (included === null) {
            context.warn(
                `GitBook include "${target}" could not be resolved and was removed.`,
                context.pagePath,
            )
            return ""
        }
        context.noteTransformation("inline resolvable GitBook include blocks")
        return `\n${included.trim()}\n`
    })

    source = replaceContainer(source, "content-ref", (rawAttributes, body) => {
        const attributes = parseTagAttributes(rawAttributes)
        const target = attributes.url ?? attributes.src ?? ""
        const label = stripMarkdownInline(body)
        const title =
            label && label !== "."
                ? label
                : humanize(basename(target.split(/[?#]/)[0] ?? "page")) ||
                  "Related page"
        context.noteTransformation(
            "GitBook content-ref blocks → Card components",
        )
        return cardMarkup({ title, href: target, body: "" })
    })
    source = replaceSelfClosing(source, "content-ref", (rawAttributes) => {
        const attributes = parseTagAttributes(rawAttributes)
        const target = attributes.url ?? attributes.src ?? ""
        context.noteTransformation(
            "GitBook content-ref blocks → Card components",
        )
        return cardMarkup({
            title:
                humanize(basename(target.split(/[?#]/)[0] ?? "page")) ||
                "Related page",
            href: target,
        })
    })

    source = source.replace(
        /{{\s*(space|page)\.vars\.([A-Za-z0-9_-]+)\s*}}/g,
        (_whole: string, scope: string, key: string) => {
            const variables =
                scope === "space" ? context.variables : context.pageVariables
            const value = variables[key]
            if (value === undefined) {
                context.warn(
                    `GitBook ${scope} variable "${key}" has no value in .gitbook/vars.yaml or page frontmatter; it was converted to inline code.`,
                    context.pagePath,
                )
                return `\`${scope}.vars.${key}\``
            }
            context.noteTransformation(
                "static GitBook variable expressions → literal values",
            )
            return value
        },
    )
    source = source.replace(
        /{{\s*([^{}\s][^{}]*?)\s*}}/g,
        (_whole: string, expression: string) => {
            context.warn(
                `Unsupported GitBook expression "${expression}" was converted to inline code.`,
                context.pagePath,
            )
            return `\`${expression}\``
        },
    )

    const renderEmbed = (rawAttributes: string, body: string): string => {
        const attributes = parseTagAttributes(rawAttributes)
        const url = attributes.url ?? attributes.src ?? ""
        const bodyText = stripMarkdownInline(body)
        const caption = bodyText || attributes.caption || attributes.title || ""
        context.noteTransformation(
            "GitBook embed blocks → external Card components",
        )
        return cardMarkup({
            title: caption || "Embedded content",
            href: url,
            ...(bodyText ? { body: bodyText } : {}),
        })
    }
    source = replaceContainer(source, "embed", renderEmbed)
    source = replaceSelfClosing(source, "embed", (attributes) =>
        renderEmbed(attributes, ""),
    )

    const renderFile = (rawAttributes: string, body: string): string => {
        const attributes = parseTagAttributes(rawAttributes)
        const target = attributes.src ?? attributes.url ?? ""
        const caption = stripMarkdownInline(body)
        context.noteTransformation("GitBook file blocks → Card download links")
        return cardMarkup({
            title: caption || humanize(basename(target)) || "Download file",
            href: target,
            ...(caption ? { body: caption } : {}),
        })
    }
    source = replaceContainer(source, "file", renderFile)
    source = replaceSelfClosing(source, "file", (attributes) =>
        renderFile(attributes, ""),
    )

    const renderSwaggerBody = (body: string): string => {
        let rendered = replaceContainer(
            body,
            "swagger-description",
            (_attributes, description) => `\n${description.trim()}\n`,
        )
        rendered = replaceContainer(
            rendered,
            "swagger-parameter",
            (rawAttributes, parameterBody) => {
                const attributes = parseTagAttributes(rawAttributes)
                const location = attributes.in ?? "body"
                const name = attributes.name ?? "parameter"
                const prop = ["path", "query", "body", "header"].includes(
                    location,
                )
                    ? location
                    : "name"
                const value = prop === "name" ? `${location} ${name}` : name
                const required =
                    attributes.required === "true" ? " required" : ""
                const type = attributes.type
                    ? ` type=${jsxTextAttribute(attributes.type)}`
                    : ""
                return `\n<ParamField ${prop}=${jsxTextAttribute(value)}${type}${required}>\n\n${parameterBody.trim()}\n\n</ParamField>\n`
            },
        )
        rendered = replaceContainer(
            rendered,
            "swagger-response",
            (rawAttributes, responseBody) => {
                const attributes = parseTagAttributes(rawAttributes)
                const [rawStatus = "response", ...label] = (
                    attributes.status ?? ""
                ).split(/\s+/)
                const status = rawStatus.replace(/:$/, "")
                const type = label.join(" ")
                const description = [
                    attributes.description,
                    responseBody.trim(),
                ]
                    .filter(Boolean)
                    .join("\n\n")
                return `\n<ResponseField name=${jsxTextAttribute(status)}${type ? ` type=${jsxTextAttribute(type)}` : ""}>\n\n${description}\n\n</ResponseField>\n`
            },
        )
        return rendered.trim()
    }

    const renderOpenapi = (
        rawAttributes: string,
        body = "",
        structured = false,
    ): string => {
        const attributes = parseTagAttributes(rawAttributes)
        const target = attributes.src ?? attributes.url ?? ""
        const method = [attributes.method?.toUpperCase(), attributes.path]
            .filter(Boolean)
            .join(" ")
        const swaggerBody = structured ? renderSwaggerBody(body) : ""
        if (swaggerBody) {
            context.noteTransformation(
                "GitBook swagger blocks → Margin API field components",
            )
            const heading = method || attributes.summary || "API reference"
            const link = target ? `[OpenAPI document](${target})\n\n` : ""
            const baseUrl = attributes.baseUrl
                ? `Base URL: \`${attributes.baseUrl}\`\n\n`
                : ""
            const summary =
                method && attributes.summary ? `${attributes.summary}\n\n` : ""
            return `\n### ${heading}\n\n${link}${baseUrl}${summary}${swaggerBody}\n`
        }
        context.noteTransformation(
            "GitBook OpenAPI blocks → external Card links",
        )
        return cardMarkup({
            title: method || attributes.summary || "OpenAPI reference",
            href: target,
            body: "Open this API reference in its original OpenAPI document. Import the specification into Margin to render an interactive API console.",
        })
    }
    source = replaceContainer(source, "openapi", (attributes, body) =>
        renderOpenapi(attributes, body),
    )
    source = replaceSelfClosing(source, "openapi", (attributes) =>
        renderOpenapi(attributes),
    )
    source = replaceContainer(source, "swagger", (attributes, body) =>
        renderOpenapi(attributes, body, true),
    )
    source = replaceSelfClosing(source, "swagger", (attributes) =>
        renderOpenapi(attributes, "", true),
    )

    source = replaceContainer(source, "tabs", (_rawAttributes, body) => {
        const rendered = replaceContainer(
            body,
            "tab",
            (rawAttributes, tabBody) => {
                const attributes = parseTagAttributes(rawAttributes)
                const title = attributes.title ?? "Tab"
                return `\n<Tab title=${jsxTextAttribute(title)}>\n\n${tabBody.trim()}\n\n</Tab>\n`
            },
        )
        context.noteTransformation("GitBook tabs → Margin Tabs components")
        return `\n<Tabs>\n${rendered.trim()}\n</Tabs>\n`
    })

    source = replaceContainer(source, "stepper", (_rawAttributes, body) => {
        const rendered = replaceContainer(
            body,
            "step",
            (_stepAttributes, stepBody) => {
                const heading = firstHeading(stepBody.trim())
                const title = heading.title
                    ? ` title=${jsxTextAttribute(heading.title)}`
                    : ""
                return `\n<Step${title}>\n\n${heading.body.trim()}\n\n</Step>\n`
            },
        )
        context.noteTransformation(
            "GitBook stepper blocks → Margin Steps components",
        )
        return `\n<Steps>\n${rendered.trim()}\n</Steps>\n`
    })

    source = replaceContainer(source, "columns", (_rawAttributes, body) => {
        const columns: string[] = []
        const rendered = replaceContainer(
            body,
            "column",
            (_columnAttributes, columnBody) => {
                columns.push(columnBody.trim())
                return ""
            },
        )
        if (rendered.trim() || columns.length === 0) return body
        context.noteTransformation(
            "GitBook column blocks → Margin Columns layouts",
        )
        return `\n<Columns cols=${jsxTextAttribute(String(Math.min(Math.max(columns.length, 1), 4)))}>\n\n${columns
            .map((column) => `<div>\n\n${column}\n\n</div>`)
            .join("\n\n")}\n\n</Columns>\n`
    })

    source = replaceContainer(source, "updates", (_rawAttributes, body) => {
        const rendered = replaceContainer(
            body,
            "update",
            (rawAttributes, updateBody) => {
                const attributes = parseTagAttributes(rawAttributes)
                const label = attributes.date ?? attributes.label ?? "Update"
                const tags = tagsExpression(attributes.tags) ?? ""
                return `\n<Update label=${jsxTextAttribute(label)}${tags}>\n\n${updateBody.trim()}\n\n</Update>\n`
            },
        )
        context.noteTransformation(
            "GitBook update blocks → Margin Update entries",
        )
        return `\n${rendered.trim()}\n`
    })

    source = replaceContainer(source, "hint", (rawAttributes, body) => {
        const attributes = parseTagAttributes(rawAttributes)
        const style = (attributes.style ?? "info").toLowerCase()
        const component =
            style === "success"
                ? "Check"
                : style === "warning"
                  ? "Warning"
                  : style === "danger"
                    ? "Danger"
                    : "Info"
        context.noteTransformation(
            "GitBook hint blocks → Margin callout components",
        )
        return `\n<${component}>\n\n${body.trim()}\n\n</${component}>\n`
    })

    source = replaceContainer(source, "code", (_rawAttributes, body) => {
        context.noteTransformation(
            "GitBook code wrappers → plain fenced code blocks",
        )
        return `\n${body.trim()}\n`
    })

    // Expandables are HTML in GitBook. Margin's component receives the same
    // title/body split while remaining ordinary markdown inside.
    source = source.replace(
        /<details(?:\s+open)?\s*>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi,
        (_whole: string, rawTitle: string, body: string) => {
            context.noteTransformation(
                "GitBook details blocks → Margin Expandable components",
            )
            return `\n<Expandable title=${jsxTextAttribute(stripMarkdownInline(rawTitle) || "Details")}>\n\n${body.trim()}\n\n</Expandable>\n`
        },
    )

    // Remove unsupported legacy/plugin wrappers but keep their body text. The
    // ingest compiler would otherwise have to discard the whole construct.
    const beforeStrip = source
    source = source.replace(/{%\s*\/?[a-zA-Z][\w-]*(?:[\s\S]*?)%}/g, "")
    if (source !== beforeStrip)
        context.noteTransformation(
            "unsupported GitBook block markers removed while preserving content",
        )

    source = source.replace(/<!--[\s\S]*?-->/g, "")
    source = source.replace(
        /\$\$([\s\S]*?)\$\$/g,
        (_whole: string, math: string) =>
            `$$${math.replace(/([{}])/g, "\\$1")}$$`,
    )

    // Markdown autolinks (<https://example.com>) are links in GitBook but
    // JSX-looking text in MDX. Convert them before escaping placeholders.
    source = source.replace(
        /<(https?:\/\/[^>\s]+)>/g,
        (_whole: string, url: string) => `[${url}](${url})`,
    )

    // HTML authored for GitBook uses HTML spelling. MDX needs JSX-compatible
    // attributes and explicitly closed void elements.
    source = source.replace(/(<[a-z][^<>]*?)\sclass=/g, "$1 className=")
    source = source.replace(
        /(<[a-z][^<>]*?)\sstyle=("([^"]*)"|'([^']*)')/g,
        "$1",
    )
    source = source.replace(
        /<(br|hr|img|source)(\s[^<>]*?)?>/g,
        (whole: string, tag: string, attributes: string | undefined) =>
            whole.endsWith("/>") ? whole : `<${tag}${attributes ?? ""} />`,
    )
    source = escapeInvalidJsxLikeText(source)

    source = source.replace(
        /<code\s+class(?:Name)?="expression">([\s\S]*?)<\/code>/g,
        (_whole: string, expression: string) => {
            const trimmed = expression.trim()
            const space = /^space\.vars\.([A-Za-z0-9_-]+)$/.exec(trimmed)
            const page = /^page\.vars\.([A-Za-z0-9_-]+)$/.exec(trimmed)
            const key = space?.[1] ?? page?.[1]
            const variables = space ? context.variables : context.pageVariables
            const value = key ? variables[key] : undefined
            if (value !== undefined) {
                context.noteTransformation(
                    "static GitBook variable expressions → literal values",
                )
                return value
            }
            return `\`${trimmed}\``
        },
    )

    source = rewriteMarkdownAndHtmlLinks(source, context)
    return unmaskCodeFences(source, masked.blocks)
}

function rewriteMarkdownAndHtmlLinks(
    source: string,
    context: ConversionContext,
): string {
    let rewritten = source.replace(
        /(!?)\[([^\]]*)\]\((<[^>]+>|[^)\s]+)((?:\s+["'][^"']*["'])?)\)/g,
        (
            whole: string,
            bang: string,
            label: string,
            destination: string,
            title: string,
        ) => {
            const raw =
                destination.startsWith("<") && destination.endsWith(">")
                    ? destination.slice(1, -1)
                    : destination
            const next = context.rewriteUrl(raw, context.pagePath)
            if (next === raw) return whole
            return `${bang}[${label}](${next}${title ?? ""})`
        },
    )
    rewritten = rewritten.replace(
        /\b(src|href|poster)=("([^"]*)"|'([^']*)')/g,
        (
            whole: string,
            attribute: string,
            quoted: string,
            doubleValue: string | undefined,
            singleValue: string | undefined,
        ) => {
            const raw = doubleValue ?? singleValue ?? ""
            const next = context.rewriteUrl(raw, context.pagePath)
            if (next === raw) return whole
            const quote = quoted.startsWith("'") ? "'" : '"'
            return `${attribute}=${quote}${next}${quote}`
        },
    )
    return rewritten
}

function extractFrontmatter(markdown: string): {
    data: Record<string, unknown>
    body: string
    hadFrontmatter: boolean
} {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown)
    if (!match) return { data: {}, body: markdown, hadFrontmatter: false }
    let parsed: unknown = {}
    try {
        parsed = parseYaml(match[1] ?? "")
    } catch {
        parsed = {}
    }
    return {
        data: isRecord(parsed) ? parsed : {},
        body: markdown.slice(match[0].length),
        hadFrontmatter: true,
    }
}

function renderFrontmatter(input: Record<string, unknown>): {
    frontmatter: string
    pageVariables: Record<string, string>
    dropped: string[]
} {
    const gitbookOnly = new Set(["cover", "coverY", "layout", "vars"])
    const output: Record<string, unknown> = {}
    const dropped: string[] = []
    for (const [key, value] of Object.entries(input)) {
        if (gitbookOnly.has(key)) dropped.push(key)
        else output[key] = value
    }
    if (
        isRecord(input.layout) &&
        input.layout.width === "wide" &&
        output.mode === undefined
    )
        output.mode = "wide"
    const variablesInput = isRecord(input.vars) ? input.vars : {}
    const pageVariables = Object.fromEntries(
        Object.entries(variablesInput).flatMap(([key, value]) =>
            typeof value === "string" || typeof value === "number"
                ? [[key, String(value)]]
                : [],
        ),
    )
    if (Object.keys(output).length === 0)
        return { frontmatter: "", pageVariables, dropped }
    return {
        frontmatter: `---\n${stringifyYaml(output).trim()}\n---\n\n`,
        pageVariables,
        dropped,
    }
}

type SummaryItem = {
    indent: number
    title: string
    target: string
    children: SummaryItem[]
    pseudo: boolean
}

type SummarySection = {
    title: string | null
    items: SummaryItem[]
}

function parseSummary(markdown: string): SummarySection[] {
    const sections: SummarySection[] = []
    let current: SummarySection = { title: null, items: [] }
    sections.push(current)

    for (const line of markdown.split(/\r?\n/)) {
        const heading = /^(#{2,6})\s+(.+?)\s*(?:<a\s+[^>]*><\/a>)?\s*$/.exec(
            line,
        )
        if (heading) {
            current = {
                title: (heading[2] ?? "").replace(/\s+/g, " ").trim(),
                items: [],
            }
            sections.push(current)
            continue
        }
        if (/^#\s+/.test(line)) continue
        const item =
            /^(\s*)(?:<>\s*)?[*+-]\s+\[([^\]]+)\]\((<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\)/.exec(
                line,
            )
        if (!item) continue
        current.items.push({
            indent: (item[1] ?? "").replace(/\t/g, "    ").length,
            title: (item[2] ?? "").trim(),
            target: item[3] ?? "",
            children: [],
            pseudo: /^\s*<>/.test(line),
        })
    }

    for (const section of sections)
        section.items = nestSummaryItems(section.items)
    return sections.filter(
        (section) => section.title !== null || section.items.length > 0,
    )
}

function nestSummaryItems(flat: SummaryItem[]): SummaryItem[] {
    const roots: SummaryItem[] = []
    const stack: SummaryItem[] = []
    for (const item of flat) {
        while (stack.length > 0 && (stack.at(-1)?.indent ?? -1) >= item.indent)
            stack.pop()
        const parent = stack.at(-1)
        if (parent) parent.children.push(item)
        else roots.push(item)
        stack.push(item)
    }
    return roots
}

function normalizeTargetPath(value: string): string {
    const split = splitUrlSuffix(value.trim())
    return normalizePath(decodePathComponent(split.pathname))
}

function createPathLookup(files: SourceFile[]): Map<string, SourceFile> {
    return new Map(files.map((file) => [pathKey(file.path), file]))
}

function resolveGitBookTarget(input: {
    target: string
    fromPath: string
    filesByPath: Map<string, SourceFile>
}): { file: SourceFile | null; suffix: string } {
    const trimmed = input.target.trim()
    const unwrapped =
        trimmed.startsWith("<") && trimmed.endsWith(">")
            ? trimmed.slice(1, -1)
            : trimmed
    const split = splitUrlSuffix(unwrapped)
    if (!split.pathname) return { file: null, suffix: split.suffix }
    const pathname = decodePathComponent(split.pathname)
    const candidates: string[] = []
    if (pathname.startsWith("/")) candidates.push(normalizePath(pathname))
    else {
        candidates.push(
            normalizePath(
                posix.normalize(
                    posix.join(posix.dirname(input.fromPath), pathname),
                ),
            ),
        )
        candidates.push(normalizePath(pathname))
    }
    for (const candidate of candidates) {
        const file = input.filesByPath.get(pathKey(candidate))
        if (file) return { file, suffix: split.suffix }
    }
    return { file: null, suffix: split.suffix }
}

function allocatePath(desired: string, used: Set<string>): string {
    const key = pathKey(desired)
    if (!used.has(key)) {
        used.add(key)
        return desired
    }
    const extension = desired.match(/\.[^./]+$/)?.[0] ?? ""
    const stem = desired.slice(0, desired.length - extension.length)
    for (let index = 2; index < 1000; index += 1) {
        const candidate = `${stem}-gitbook-${index}${extension}`
        const candidateKey = pathKey(candidate)
        if (!used.has(candidateKey)) {
            used.add(candidateKey)
            return candidate
        }
    }
    throw new Error(
        `could not allocate a unique migration output path for ${desired}`,
    )
}

function configFieldReports(
    config: GitbookConfig | null,
    hasSummary: boolean,
): MigrationFieldReport[] {
    if (!config)
        return [
            {
                path: "SUMMARY.md",
                disposition: hasSummary ? "supported" : "ignored",
                reason: hasSummary
                    ? "GitBook table-of-contents entries are converted into Margin navigation."
                    : "No GitBook summary was present; navigation is inferred from the file tree.",
            },
        ]
    return [
        {
            path: "root",
            disposition: "supported",
            reason: "Selects the Git Sync content root converted by the migration.",
        },
        {
            path: "structure.readme",
            disposition: "adapted",
            reason: "The configured GitBook homepage becomes Margin's root index page.",
        },
        {
            path: "structure.summary",
            disposition: "supported",
            reason: "GitBook table-of-contents entries are converted into Margin navigation.",
        },
        {
            path: "redirects",
            disposition: config.redirects ? "supported" : "ignored",
            reason: config.redirects
                ? "GitBook redirects are converted to docs.json redirect rules."
                : "No GitBook redirects were configured.",
        },
    ]
}

function markdownOutputPath(input: {
    sourcePath: string
    readmeKey: string
    used: Set<string>
}): string | null {
    const key = pathKey(input.sourcePath)
    if (key === "readme.md" && key !== input.readmeKey) return null
    let stem = input.sourcePath.replace(MARKDOWN, "")
    if (key === input.readmeKey) stem = "index"
    else if (/(^|\/)readme$/i.test(stem))
        stem = `${stem.slice(0, stem.length - "readme".length)}index`
    return allocatePath(`${stem}.mdx`, input.used)
}

function buildFallbackNavigation(pagePaths: string[]): PageRef[] {
    const stems = pagePaths.map(outputStem).sort((a, b) => {
        if (a === "index") return -1
        if (b === "index") return 1
        return a.localeCompare(b)
    })
    return stems
}

function parseGitBookVariables(
    files: SourceFile[],
    contents: Map<string, string>,
): Record<string, string> {
    const varsFile = files.find(
        (file) => pathKey(file.path) === ".gitbook/vars.yaml",
    )
    if (!varsFile) return {}
    const body = contents.get(pathKey(varsFile.path))
    if (!body) return {}
    try {
        const parsed: unknown = parseYaml(body)
        if (!isRecord(parsed)) return {}
        return Object.fromEntries(
            Object.entries(parsed).flatMap(([key, value]) =>
                typeof value === "string" || typeof value === "number"
                    ? [[key, String(value)]]
                    : [],
            ),
        )
    } catch {
        return {}
    }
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
        throw new Error(`unsafe migration output path: ${path}`)
    return join(out, ...normalized.split("/"))
}

async function writeConvertedSnapshot(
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

function violationsOf(result: DocsViolation[]): Array<{
    path: string
    message: string
    line?: number
}> {
    return result.map((violation) => ({
        path: violation.path,
        message: violation.message,
        ...(violation.line === undefined ? {} : { line: violation.line }),
    }))
}

export interface MigrateGitBookOptions {
    source: string
    out: string
    force?: boolean
    reportPath?: string
}

/** Convert one GitBook space into a Margin docs tree. The converter writes a
 * new tree only after the converted output passes the real ingest compiler. */
export async function migrateGitBook(
    options: MigrateGitBookOptions,
): Promise<MigrationReport> {
    const source = resolve(options.source)
    const out = resolve(options.out)
    const inspection = await inspectGitBookSource(source)
    if (!inspection)
        throw new Error(
            `source directory is not a GitBook docs space: ${source}`,
        )

    const canonicalSource = await canonicalPath(inspection.contentRoot)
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

    const contentRoot = inspection.contentRoot
    const files = await listSourceFiles(contentRoot)
    const filesByPath = createPathLookup(files)
    const textContents = new Map<string, string>()
    for (const file of files) {
        if (file.text)
            textContents.set(
                pathKey(file.path),
                await readFile(file.full, "utf8"),
            )
    }

    const readmeKey = pathKey(inspection.readmePath)
    const summaryKey = pathKey(inspection.summaryPath)
    const usedOutputPaths = new Set<string>()
    const outputPathBySource = new Map<string, string>()
    const skipped = new Set<string>()
    const transformations = new Set<string>()
    const diagnostics: Diagnostic[] = []
    const warn = (message: string, path?: string) => {
        diagnostics.push({
            code: "unsupported_field",
            severity: "warn",
            message,
            ...(path ? { path } : {}),
        })
    }
    const noteTransformation = (value: string) => transformations.add(value)

    for (const file of files) {
        const key = pathKey(file.path)
        if (key === summaryKey || key === pathKey(".gitbook/vars.yaml")) {
            skipped.add(key)
            continue
        }
        if (key.startsWith(".gitbook/includes/")) {
            skipped.add(key)
            continue
        }
        if (key.startsWith(".gitbook/")) {
            if (
                key.startsWith(".gitbook/assets/") &&
                GITBOOK_ASSET.test(file.path)
            ) {
                const assetName = key.slice(".gitbook/assets/".length)
                const output = allocatePath(
                    `assets/${assetName}`,
                    usedOutputPaths,
                )
                outputPathBySource.set(key, output)
                noteTransformation(
                    ".gitbook/assets files → visible assets/ tree",
                )
            } else skipped.add(key)
            continue
        }
        if (
            key === pathKey(".gitbook.yaml") ||
            key === pathKey(".gitbook.yml") ||
            key === pathKey("gitbook-docs.yaml") ||
            key === pathKey("book.json")
        ) {
            skipped.add(key)
            continue
        }
        if (key === "docs.json") {
            skipped.add(key)
            warn(
                "Source docs.json was not copied because the generated Margin configuration uses that path.",
                file.path,
            )
            continue
        }
        if (MARKDOWN.test(file.path)) {
            const output = markdownOutputPath({
                sourcePath: file.path,
                readmeKey,
                used: usedOutputPaths,
            })
            if (!output) {
                skipped.add(key)
                continue
            }
            outputPathBySource.set(key, output)
            continue
        }
        if (!file.text && MARGIN_ADMITTED.test(file.path)) {
            outputPathBySource.set(
                key,
                allocatePath(file.path, usedOutputPaths),
            )
            continue
        }
        if (
            file.text &&
            MARGIN_ADMITTED.test(file.path) &&
            !MARKDOWN.test(file.path)
        ) {
            outputPathBySource.set(
                key,
                allocatePath(file.path, usedOutputPaths),
            )
        } else skipped.add(key)
    }

    transformations.add("GitBook markdown pages → MDX pages")
    if ([...outputPathBySource.keys()].some((key) => key === readmeKey))
        transformations.add(
            "configured GitBook readme → Margin root index page",
        )
    if (
        [...outputPathBySource.keys()].some(
            (key) => /(^|\/)readme\.md$/i.test(key) && key !== readmeKey,
        )
    )
        transformations.add("nested GitBook README pages → folder index pages")
    transformations.add("SUMMARY.md navigation → docs.json navigation")

    const rewriteUrl = (value: string, fromPath: string): string => {
        const trimmed = value.trim()
        if (
            !trimmed ||
            trimmed.startsWith("#") ||
            /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
            trimmed.startsWith("//")
        )
            return value
        const resolved = resolveGitBookTarget({
            target: trimmed,
            fromPath,
            filesByPath,
        })
        if (!resolved.file) return value
        const output = outputPathBySource.get(pathKey(resolved.file.path))
        if (!output) return value
        if (MARKDOWN.test(resolved.file.path)) {
            return `${encodeUrlPath(servedPathForStem(outputStem(output)))}${resolved.suffix}`
        }
        return `${encodeUrlPath(`/${output}`)}${resolved.suffix}`
    }

    const includeText = (value: string): string | null => {
        const normalized = normalizeTargetPath(value)
        const includeName = basename(normalized).replace(/\.(md|mdx)$/i, "")
        const direct = filesByPath.get(pathKey(normalized))
        const byInclude = filesByPath.get(
            pathKey(`.gitbook/includes/${includeName}.md`),
        )
        const file = direct ?? byInclude
        if (!file) return null
        return textContents.get(pathKey(file.path)) ?? null
    }

    const convertedFiles: DocsSnapshotFile[] = []
    const pageOutputPaths: string[] = []
    const spaceVariables = parseGitBookVariables(files, textContents)
    for (const [sourceKey, outputPath] of [
        ...outputPathBySource.entries(),
    ].sort(([a], [b]) => a.localeCompare(b))) {
        const sourceFile = filesByPath.get(sourceKey)
        if (!sourceFile || skipped.has(sourceKey)) continue
        if (MARKDOWN.test(sourceFile.path)) {
            const original = textContents.get(sourceKey) ?? ""
            const extracted = extractFrontmatter(original)
            const leadingTitle = splitLeadingTitle(extracted.body)
            const frontmatterInput = { ...extracted.data }
            if (
                leadingTitle.title &&
                (!frontmatterInput.title ||
                    frontmatterInput.title === leadingTitle.title)
            ) {
                frontmatterInput.title = leadingTitle.title
                extracted.body = leadingTitle.body
                noteTransformation(
                    "leading GitBook page title → MDX frontmatter",
                )
            }
            const rendered = renderFrontmatter(frontmatterInput)
            if (rendered.dropped.length > 0)
                noteTransformation("GitBook-only page frontmatter removed")
            const context: ConversionContext = {
                rewriteUrl,
                includeText,
                variables: spaceVariables,
                pageVariables: rendered.pageVariables,
                noteTransformation,
                warn,
                pagePath: sourceFile.path,
            }
            const body = transformGitBookBlocks(extracted.body, context)
            convertedFiles.push({
                path: outputPath,
                kind: "text",
                content: `${rendered.frontmatter}${body.trimStart()}`,
            })
            pageOutputPaths.push(outputPath)
            continue
        }
        if (sourceFile.text) {
            convertedFiles.push({
                path: outputPath,
                kind: "text",
                content: textContents.get(sourceKey) ?? "",
            })
        } else {
            convertedFiles.push({
                path: outputPath,
                kind: "binary",
                bytes: new Uint8Array(await readFile(sourceFile.full)),
            })
        }
    }
    const summaryFile = filesByPath.get(summaryKey)
    const summary = summaryFile
        ? textContents.get(pathKey(summaryFile.path))
        : null
    const seenStems = new Set<string>()
    const missingTargets: string[] = []
    const externalTargets: string[] = []

    const refForTarget = (target: string, fromPath: string): string | null => {
        if (/^https?:\/\//i.test(target)) {
            externalTargets.push(target)
            return null
        }
        const resolved = resolveGitBookTarget({ target, fromPath, filesByPath })
        if (!resolved.file) {
            missingTargets.push(target)
            return null
        }
        const output = outputPathBySource.get(pathKey(resolved.file.path))
        if (!output || !MARKDOWN.test(resolved.file.path)) return null
        const stem = outputStem(output)
        if (seenStems.has(stem)) return null
        seenStems.add(stem)
        return stem
    }

    const convertSummaryItem = (
        item: SummaryItem,
        fromPath: string,
    ): PageRef | null => {
        if (item.pseudo) return null
        const children = item.children
            .map((child) => convertSummaryItem(child, fromPath))
            .filter((child): child is PageRef => child !== null)
        const ownRef = refForTarget(item.target, fromPath)
        if (children.length === 0) return ownRef
        const group: GroupNode = {
            group: item.title,
            pages: children,
            ...(ownRef ? { root: ownRef } : {}),
        }
        return group
    }

    let loosePages: PageRef[] = []
    let navigationGroups: GroupNode[] = []
    if (summary) {
        const sections = parseSummary(summary)
        loosePages = sections
            .filter((section) => section.title === null)
            .flatMap((section) =>
                section.items
                    .map((item) =>
                        convertSummaryItem(
                            item,
                            summaryFile?.path ?? inspection.summaryPath,
                        ),
                    )
                    .filter((item): item is PageRef => item !== null),
            )
        navigationGroups = sections
            .filter((section) => section.title !== null)
            .flatMap((section) => {
                const pages = section.items
                    .map((item) =>
                        convertSummaryItem(
                            item,
                            summaryFile?.path ?? inspection.summaryPath,
                        ),
                    )
                    .filter((item): item is PageRef => item !== null)
                return pages.length > 0
                    ? [{ group: section.title ?? "Documentation", pages }]
                    : []
            })
    }
    if (loosePages.length === 0 && navigationGroups.length === 0) {
        loosePages = buildFallbackNavigation(pageOutputPaths)
        transformations.add("file tree → inferred docs.json navigation")
    }
    if (missingTargets.length > 0)
        warn(
            `SUMMARY.md targets missing from the space were omitted: ${[...new Set(missingTargets)].slice(0, 8).join(", ")}`,
            inspection.summaryPath,
        )
    if (externalTargets.length > 0)
        warn(
            `External SUMMARY.md links were omitted because Margin navigation entries cannot carry their labels yet: ${[...new Set(externalTargets)].slice(0, 8).join(", ")}`,
            inspection.summaryPath,
        )

    let siteName = humanize(basename(contentRoot)) || "GitBook Documentation"
    const siteConfigBody = textContents.get(pathKey("gitbook-docs.yaml"))
    if (siteConfigBody) {
        try {
            const parsed = gitbookSiteSchema.safeParse(
                parseYaml(siteConfigBody),
            )
            if (parsed.success && parsed.data.site?.title)
                siteName = parsed.data.site.title
        } catch {
            // A malformed site-level file is not fatal to a single-space migration.
        }
    }
    const readmeContent = filesByPath.get(readmeKey)
        ? textContents.get(readmeKey)
        : null
    if (!siteConfigBody && readmeContent) {
        const frontmatter = extractFrontmatter(readmeContent)
        const title = /^#\s+(.+)$/m.exec(frontmatter.body)?.[1]
        if (title) siteName = stripMarkdownInline(title)
    }

    const redirects = Object.entries(
        inspection.config?.redirects ?? {},
    ).flatMap(([sourcePath, destination]) => {
        const cleanSource = normalizePath(sourcePath)
        if (!cleanSource) return []
        const rewritten = rewriteUrl(destination, inspection.readmePath)
        const split = splitUrlSuffix(destination)
        const fallbackStem = normalizePath(split.pathname).replace(MARKDOWN, "")
        return [
            {
                source: `/${cleanSource.replace(/^\/+/, "")}`,
                destination:
                    rewritten !== destination
                        ? rewritten
                        : `${servedPathForStem(fallbackStem)}${split.suffix}`,
                permanent: true,
            },
        ]
    })
    if (redirects.length > 0)
        transformations.add(".gitbook.yaml redirects → docs.json redirects")

    const docsConfig = {
        name: siteName,
        navigation: {
            ...(loosePages.length > 0 ? { pages: loosePages } : {}),
            ...(navigationGroups.length > 0
                ? { groups: navigationGroups }
                : {}),
        },
        ...(redirects.length > 0 ? { redirects } : {}),
    }
    convertedFiles.unshift({
        path: "docs.json",
        kind: "text",
        content: `${JSON.stringify(docsConfig, null, 4)}\n`,
    })

    const generatedAt = new Date().toISOString()
    const configFile = inspection.configPath
        ? inspection.configFile
        : "SUMMARY.md"
    const fields = configFieldReports(inspection.config, summary !== null)
    const compiled = await compileDocs(convertedFiles)
    if (!compiled.ok) {
        return migrationReportSchema.parse({
            version: 1,
            status: "failed",
            platform: "gitbook",
            source,
            out,
            generatedAt,
            files: { copied: 0 },
            transformations: [...transformations].sort(),
            config: { file: configFile, legacyMintJson: false, fields },
            pages: { count: 0 },
            diagnostics: [...diagnostics],
            violations: violationsOf(compiled.violations),
        })
    }

    await prepareOutputDir(out, options.force === true)
    const copied = await writeConvertedSnapshot(convertedFiles, out)
    return migrationReportSchema.parse({
        version: 1,
        status: "passed",
        platform: "gitbook",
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
