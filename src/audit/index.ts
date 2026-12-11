import { readdir, readFile, stat } from "node:fs/promises"
import { basename, join, relative, resolve, sep } from "node:path"
import ignore from "ignore"
import { parse as parseYaml } from "yaml"
import { CONFIG_EXTENSION_KEY } from "../types/constants.ts"
import {
    AUDIT_SCHEMA_VERSION,
    type AuditConfigReport,
    type AuditDimension,
    type AuditFileMetrics,
    type AuditFileReport,
    type AuditFinding,
    type AuditOptions,
    type AuditReport,
    type AuditSeverity,
} from "./types.ts"

export * from "./types.ts"

export const DEFAULT_AUDIT_OPTIONS: AuditOptions = {
    largePageTokens: 2400,
}

const DIMENSIONS: AuditDimension[] = [
    "token-efficiency",
    "agent-readability",
    "metadata",
]
const DIMENSION_WEIGHTS: Record<AuditDimension, number> = {
    "token-efficiency": 0.35,
    "agent-readability": 0.4,
    metadata: 0.25,
}

const RULES = {
    "frontmatter-invalid": {
        rationale:
            "Agents and indexing surfaces rely on frontmatter metadata; invalid YAML makes that metadata unavailable.",
        recommendation:
            "Fix the YAML frontmatter so title and description fields can be read.",
    },
    "frontmatter-unclosed": {
        rationale:
            "A frontmatter opening fence without a closing fence is treated as prose, so metadata never reaches the documentation index.",
        recommendation:
            "Close the frontmatter block with a line containing only ---.",
    },
    "frontmatter-field-type": {
        rationale:
            "A metadata field with the wrong type is ignored or can make the page metadata invalid.",
        recommendation:
            "Use a string value for title and description metadata.",
    },
    "missing-title": {
        rationale:
            "Explicit titles give retrieval indexes and agents a stable page label independent of filename derivation.",
        recommendation:
            "Add a frontmatter title or one clear level-one heading.",
    },
    "missing-description": {
        rationale:
            "Descriptions are the main relevance signal in llms.txt-style indexes and agent page selection.",
        recommendation:
            "Add a concise frontmatter description stating what the page helps the reader do.",
    },
    "weak-description": {
        rationale:
            "Very short or very long descriptions give agents little selection signal or crowd out other index entries.",
        recommendation:
            "Use a specific description of roughly one sentence, ideally 40–160 characters.",
    },
    "multiple-h1": {
        rationale:
            "Multiple level-one headings make the page's primary topic ambiguous to structure-aware retrieval.",
        recommendation:
            "Keep one level-one heading and demote sibling topics to level-two headings.",
    },
    "no-headings-long": {
        rationale:
            "Long prose without headings cannot be chunked or cited precisely by documentation agents.",
        recommendation:
            "Split the page with task- or concept-oriented headings.",
    },
    "heading-level-skip": {
        rationale:
            "Skipped heading levels create a broken outline, so agents can misattribute sections to the wrong parent topic.",
        recommendation: "Move through heading levels one step at a time.",
    },
    "deep-heading": {
        rationale:
            "Very deep nesting usually means a page mixes several tasks and is hard to retrieve as one unit.",
        recommendation:
            "Flatten the outline or split deeply nested material into separate pages.",
    },
    "long-unstructured-section": {
        rationale:
            "A long section without subheadings produces oversized retrieval chunks with weak locality.",
        recommendation:
            "Add subheadings or split the section into smaller pages.",
    },
    "unlabeled-code-block": {
        rationale:
            "A language label lets agents distinguish shell commands, configuration, output, and source code.",
        recommendation: "Add a language or filename to the opening code fence.",
    },
    "oversized-code-block": {
        rationale:
            "Very large embedded examples consume context quickly and are hard for agents to quote selectively.",
        recommendation:
            "Trim the example to the relevant lines or move the full artifact behind a link.",
    },
    "image-alt-missing": {
        rationale:
            "Agents receive little useful information from an image without alternative text.",
        recommendation:
            "Write alt text that states the information the image conveys.",
    },
    "non-descriptive-link": {
        rationale:
            "Link text such as 'here' gives no retrieval signal when the link is read outside its paragraph.",
        recommendation: "Use link text that names the destination or action.",
    },
    "large-page": {
        rationale:
            "Large pages consume disproportionate context when agents retrieve the whole Markdown rendition.",
        recommendation:
            "Split the page by task or move reference detail behind links.",
    },
    "long-sentences": {
        rationale:
            "Long sentences are harder to quote accurately and often carry several facts where an agent needs one.",
        recommendation: "Split multi-step or multi-fact sentences.",
    },
    "filler-language": {
        rationale:
            "Formulaic filler adds tokens without adding instructions, facts, or constraints.",
        recommendation:
            "Remove filler phrases and state the action or fact directly.",
    },
    "repeated-content": {
        rationale:
            "Repeated sentences increase retrieval cost without increasing the information available to an agent.",
        recommendation:
            "Say each fact once and link back to the canonical section.",
    },
    "duplicate-paragraph": {
        rationale:
            "The same paragraph in multiple files duplicates context and can make answers depend on which copy is retrieved.",
        recommendation:
            "Keep the paragraph in one canonical page or reusable snippet and link to it.",
    },
    "config-invalid-json": {
        rationale:
            "The Mintlify source configuration cannot be compared when it is not valid JSON.",
        recommendation: "Fix the JSON syntax, then rerun the audit.",
    },
    "config-not-object": {
        rationale:
            "Mintlify configuration is expected to be a JSON object; other shapes provide no usable metadata.",
        recommendation:
            "Use a top-level JSON object in the configuration file.",
    },
    "legacy-mint-config": {
        rationale:
            "mint.json is the legacy Mintlify configuration name; Margin accepts it as a fallback after docs.json.",
        recommendation:
            "Prefer docs.json when you next edit the configuration.",
    },
    "config-precedence": {
        rationale:
            "When both files exist, docs.json wins and mint.json is ignored, which can hide stale configuration.",
        recommendation:
            "Remove or merge mint.json after confirming docs.json is complete.",
    },
    "missing-site-name": {
        rationale:
            "The site name identifies the documentation corpus in generated metadata and agent instructions.",
        recommendation: "Set a non-empty top-level name in docs.json.",
    },
    "missing-site-description": {
        rationale:
            "A site description is the corpus-level fallback used when page descriptions are absent.",
        recommendation:
            "Set a top-level description that names the product and audience.",
    },
    "weak-site-description": {
        rationale:
            "A very short site description gives agents little corpus-selection signal.",
        recommendation: "Use one specific sentence for the site description.",
    },
    "missing-navigation": {
        rationale:
            "Explicit navigation preserves the Mintlify information architecture instead of relying only on filesystem order.",
        recommendation:
            "Add a navigation object or confirm that filesystem-derived navigation is intentional.",
    },
    "navigation-empty": {
        rationale:
            "Navigation exists but exposes no page references, so it provides no corpus structure.",
        recommendation:
            "List pages in navigation groups, tabs, or another supported container.",
    },
    "navigation-page-missing": {
        rationale:
            "Navigation references that do not resolve to files break the source-of-truth mapping between Mintlify configuration and the docs tree.",
        recommendation: "Correct the reference or add the missing page.",
    },
    "missing-agent-instructions": {
        rationale:
            "markdown.instructions is Mintlify metadata carried into agent-facing answers; without it agents receive no corpus-specific usage guidance.",
        recommendation:
            "Add markdown.instructions when agents need product-specific guidance or constraints.",
    },
    "missing-contextual-actions": {
        rationale:
            "Contextual page actions make Markdown, MCP, and agent handoff paths discoverable from each page.",
        recommendation:
            "Configure contextual.options when page-level agent handoff is useful.",
    },
    "missing-timestamps": {
        rationale:
            "Timestamp metadata helps agents judge whether procedural documentation is current.",
        recommendation:
            "Enable metadata.timestamp if last-modified visibility is useful for the corpus.",
    },
    "markdown-schema-mismatch": {
        rationale:
            "markdown.schema advertises a schema URL, but no top-level $schema value is present to publish.",
        recommendation: "Add $schema or disable markdown.schema.",
    },
    "meta-json-invalid": {
        rationale:
            "Invalid meta.json metadata cannot contribute filesystem navigation titles or ordering.",
        recommendation: "Fix the meta.json syntax.",
    },
} satisfies Record<string, { rationale: string; recommendation: string }>

type AuditRule = keyof typeof RULES

interface InternalMetrics extends AuditFileMetrics {
    paragraphSignatures: string[]
    headingLevels: number[]
    maxSectionWords: number
    maxCodeLines: number
}

interface SourcePage {
    path: string
    kind: "page" | "snippet"
    content: string
    agentRendition: string | null
    agentContent: string | null
}

interface FrontmatterResult {
    data: Record<string, unknown>
    body: string
    error: string | null
}

function invalidMetaString(
    value: unknown,
    maxLength = Number.POSITIVE_INFINITY,
): boolean {
    return (
        value !== undefined &&
        (typeof value !== "string" || value.length > maxLength)
    )
}

function invalidMetaBoolean(value: unknown): boolean {
    return value !== undefined && typeof value !== "boolean"
}

function compactError(error: unknown): string {
    return (error instanceof Error ? error.message : String(error)).replace(
        /\s+/gu,
        " ",
    )
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clampScore(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value)))
}

function roundTenth(value: number): number {
    return Math.round(value * 10) / 10
}

function dimensionScores(
    findings: readonly AuditFinding[],
): Record<AuditDimension, number> {
    const scores: Record<AuditDimension, number> = {
        "token-efficiency": 100,
        "agent-readability": 100,
        metadata: 100,
    }
    for (const dimension of DIMENSIONS) {
        const deduction = findings
            .filter((item) => item.dimension === dimension)
            .reduce((total, item) => total + item.deduction, 0)
        scores[dimension] = clampScore(100 - deduction)
    }
    return scores
}

function weightedScore(dimensions: Record<AuditDimension, number>): number {
    return clampScore(
        DIMENSIONS.reduce(
            (total, dimension) =>
                total + dimensions[dimension] * DIMENSION_WEIGHTS[dimension],
            0,
        ),
    )
}

function finding(input: {
    rule: AuditRule
    dimension: AuditDimension
    severity: AuditSeverity
    deduction: number
    message: string
    path?: string
}): AuditFinding {
    const rule = RULES[input.rule]
    return {
        rule: input.rule,
        dimension: input.dimension,
        severity: input.severity,
        deduction: input.deduction,
        message: input.message,
        rationale: rule.rationale,
        recommendation: rule.recommendation,
        ...(input.path === undefined ? {} : { path: input.path }),
    }
}

function stripMarkdownExtension(path: string): string {
    return path.replace(/\.mdx?$/i, "")
}

function normalizePageReference(reference: string): string {
    const withoutSuffix = reference.split(/[?#]/, 1)[0] ?? reference
    const withoutSlash = withoutSuffix
        .replaceAll("\\", "/")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
    const withoutExtension = withoutSlash.replace(/\.mdx?$/i, "")
    if (withoutExtension.endsWith("/index"))
        return withoutExtension.slice(0, -"/index".length)
    return withoutExtension
}

function pageLookupKeys(path: string): string[] {
    const key = normalizePageReference(stripMarkdownExtension(path))
    return key === "index" ? [key] : [key, stripMarkdownExtension(path)]
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await stat(path)
        return true
    } catch {
        return false
    }
}

async function scanDocsTree(root: string): Promise<{
    markdownPaths: string[]
    metaPaths: string[]
    openapiPaths: string[]
    ignores: (path: string) => boolean
}> {
    const markdownPaths: string[] = []
    const metaPaths: string[] = []
    const openapiPaths: string[] = []
    const ignoreMatcher = ignore()
    for (const name of [".docsignore", ".mintignore"]) {
        const path = join(root, name)
        if (await pathExists(path))
            ignoreMatcher.add(await readFile(path, "utf8"))
    }
    const pending = [root]
    for (let current = pending.pop(); current; current = pending.pop()) {
        const entries = await readdir(current, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
            const fullPath = join(current, entry.name)
            if (entry.isDirectory()) {
                if (entry.name === "node_modules" || entry.name.startsWith("."))
                    continue
                pending.push(fullPath)
                continue
            }
            if (!entry.isFile() || entry.name.startsWith(".")) continue
            const path = relative(root, fullPath).split(sep).join("/")
            if (ignoreMatcher.ignores(path)) continue
            if (/\.mdx?$/i.test(entry.name)) markdownPaths.push(path)
            else if (entry.name === "meta.json") metaPaths.push(path)
            else if (OPENAPI_SPEC_EXTENSION.test(entry.name))
                openapiPaths.push(path)
        }
    }
    markdownPaths.sort()
    metaPaths.sort()
    openapiPaths.sort()
    return {
        markdownPaths,
        metaPaths,
        openapiPaths,
        ignores: (path) => ignoreMatcher.ignores(path),
    }
}

async function readSourcePages(
    root: string,
    markdownPaths: readonly string[],
): Promise<SourcePage[]> {
    const renditions = new Map<string, string>()
    const pagePaths: string[] = []
    for (const path of markdownPaths) {
        if (/\.agent\.md$/i.test(path))
            renditions.set(path.replace(/\.agent\.md$/i, ""), path)
        else pagePaths.push(path)
    }

    const pages: SourcePage[] = []
    for (const path of pagePaths) {
        const key = stripMarkdownExtension(path)
        const agentRendition = renditions.get(key) ?? null
        pages.push({
            path,
            kind: path.startsWith("snippets/") ? "snippet" : "page",
            content: await readFile(join(root, path), "utf8"),
            agentRendition,
            agentContent:
                agentRendition === null
                    ? null
                    : await readFile(join(root, agentRendition), "utf8"),
        })
    }
    return pages
}

function parseFrontmatter(source: string): FrontmatterResult {
    const match =
        /^\uFEFF?---\r?\n((?:[^\r\n]*\r?\n)*?)---[ \t]*(?:\r?\n|$)/.exec(source)
    if (!match) {
        if (/^\uFEFF?---(?:\r?\n|$)/.test(source))
            return { data: {}, body: source, error: "closing --- not found" }
        return { data: {}, body: source, error: null }
    }
    let parsed: unknown
    try {
        parsed = parseYaml(match[1] ?? "")
    } catch (error) {
        return {
            data: {},
            body: source.slice(match[0].length),
            error: error instanceof Error ? error.message : String(error),
        }
    }
    if (parsed === null || parsed === undefined)
        return { data: {}, body: source.slice(match[0].length), error: null }
    if (!isRecord(parsed))
        return {
            data: {},
            body: source.slice(match[0].length),
            error: "frontmatter must be a YAML object",
        }
    return { data: parsed, body: source.slice(match[0].length), error: null }
}

function countMatches(text: string, pattern: RegExp): number {
    return [...text.matchAll(pattern)].length
}

function wordsIn(text: string): string[] {
    return text.match(/[\p{L}\p{N}]+(?:['’_][\p{L}\p{N}]+)*/gu) ?? []
}

function readableMarkdown(text: string): string {
    return text
        .replace(/<[^>]+>/g, " ")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[`*_~#>|]/g, " ")
}

function normalizeProse(text: string): string {
    return readableMarkdown(text)
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
}

const FILLER_PATTERNS = [
    /\bit is important to note\b/giu,
    /\bplease note\b/giu,
    /\bas mentioned (?:above|earlier|before)\b/giu,
    /\bin order to\b/giu,
    /\bbasically\b/giu,
    /\bobviously\b/giu,
    /\bsimply\b/giu,
    /\bvery\b/giu,
    /\breally\b/giu,
    /\butilize\b/giu,
    /\bleverage\b/giu,
]
const VAGUE_LINK = /\[(?:click here|here|this|link|read more)\]\([^)]+\)/giu
const OPENAPI_OPERATION_REFERENCE =
    /^(?:get|post|put|patch|delete|head|options)\s+\//iu
const OPENAPI_SPEC_PATH =
    /(^|\/)(?:[\w.-]+\.)?(?:openapi|swagger)\.(?:json|ya?ml)$/iu
const OPENAPI_SPEC_EXTENSION = /\.(?:json|ya?ml)$/iu

function measureBody(body: string): InternalMetrics {
    const lines = body.split(/\r?\n/)
    const visibleLines: string[] = []
    const headingLevels: number[] = []
    const paragraphSignatures: string[] = []
    let inFence = false
    let fenceChar = "`"
    let fenceSize = 0
    let codeBlocks = 0
    let unlabeledCodeBlocks = 0
    let codeLines = 0
    let currentCodeLines = 0
    let maxCodeLines = 0
    let imagesWithoutAlt = 0
    let nonDescriptiveLinks = 0

    for (const line of lines) {
        const fence = /^\s*(```+|~~~+)(.*)$/.exec(line)
        if (fence) {
            const marker = fence[1] ?? ""
            if (!inFence) {
                inFence = true
                fenceChar = marker[0] ?? "`"
                fenceSize = marker.length
                codeBlocks += 1
                currentCodeLines = 0
                const label = (fence[2] ?? "").trim().split(/\s+/, 1)[0] ?? ""
                if (label === "") unlabeledCodeBlocks += 1
                continue
            }
            if ((marker[0] ?? "") === fenceChar && marker.length >= fenceSize) {
                inFence = false
                maxCodeLines = Math.max(maxCodeLines, currentCodeLines)
                continue
            }
        }
        if (inFence) {
            codeLines += 1
            currentCodeLines += 1
            continue
        }

        if (!/^\s*(?:import|export)\s/u.test(line)) visibleLines.push(line)
        nonDescriptiveLinks += countMatches(line, VAGUE_LINK)
        if (/!\[\s*\]\([^)]*\)/.test(line)) imagesWithoutAlt += 1
        for (const tag of line.match(/<(?:Image|img)\b[^>]*>/giu) ?? []) {
            const alt = /\balt\s*=\s*("[^"]*"|'[^']*'|\{[^}]*\})/u.exec(tag)
            if (!alt) {
                imagesWithoutAlt += 1
                continue
            }
            const value = (alt[1] ?? "").replace(/^["'{]|["'}]$/gu, "").trim()
            if (value === "") imagesWithoutAlt += 1
        }
        const heading = /^ {0,3}(#{1,6})\s+\S/.exec(line)
        if (heading) headingLevels.push((heading[1] ?? "").length)
    }
    if (inFence) maxCodeLines = Math.max(maxCodeLines, currentCodeLines)

    const visibleText = visibleLines.join("\n")
    const readable = readableMarkdown(visibleText)
    const prose = normalizeProse(visibleText)
    const words = wordsIn(prose)
    const sentences = readable
        .split(/[.!?]+(?:\s+|$)/u)
        .map(normalizeProse)
        .filter((sentence) => wordsIn(sentence).length >= 3)
    const sentenceCounts = new Map<string, number>()
    let repeatedSentences = 0
    for (const sentence of sentences) {
        const seen = sentenceCounts.get(sentence) ?? 0
        if (seen > 0) repeatedSentences += 1
        sentenceCounts.set(sentence, seen + 1)
    }

    for (const paragraph of visibleText
        .split(/\n\s*\n/u)
        .map(normalizeProse)
        .filter((item) => wordsIn(item).length >= 12))
        paragraphSignatures.push(paragraph)

    const sentenceWordCounts = sentences.map(
        (sentence) => wordsIn(sentence).length,
    )
    const averageSentenceWords =
        sentenceWordCounts.length === 0
            ? 0
            : roundTenth(
                  sentenceWordCounts.reduce(
                      (total, count) => total + count,
                      0,
                  ) / sentenceWordCounts.length,
              )

    let maxSectionWords = 0
    let currentSectionWords = 0
    for (const line of visibleLines) {
        if (/^ {0,3}#{1,6}\s+\S/.test(line)) {
            maxSectionWords = Math.max(maxSectionWords, currentSectionWords)
            currentSectionWords = 0
        } else if (
            !/^\s*(?:[-*+]|\d+\.)\s+/u.test(line) &&
            !/^\s*\|/u.test(line)
        ) {
            currentSectionWords += wordsIn(normalizeProse(line)).length
        }
    }
    maxSectionWords = Math.max(maxSectionWords, currentSectionWords)

    return {
        words: words.length,
        characters: body.length,
        estimatedTokens: Math.ceil(body.length / 4),
        sentences: sentences.length,
        averageSentenceWords,
        fillerPhrases: FILLER_PATTERNS.reduce(
            (total, pattern) => total + countMatches(visibleText, pattern),
            0,
        ),
        repeatedSentences,
        duplicateParagraphs: 0,
        headings: headingLevels.length,
        codeBlocks,
        unlabeledCodeBlocks,
        codeLines,
        imagesWithoutAlt,
        nonDescriptiveLinks,
        paragraphSignatures,
        headingLevels,
        maxSectionWords,
        maxCodeLines,
    }
}

function publicMetrics(metrics: InternalMetrics): AuditFileMetrics {
    const {
        paragraphSignatures: _paragraphSignatures,
        headingLevels: _headingLevels,
        maxSectionWords: _maxSectionWords,
        maxCodeLines: _maxCodeLines,
        ...publicFields
    } = metrics
    return publicFields
}

function addFileFindings(input: {
    page: SourcePage
    frontmatter: FrontmatterResult
    metrics: InternalMetrics
    largePageTokens: number
}): AuditFinding[] {
    const { page, frontmatter, metrics, largePageTokens } = input
    const findings: AuditFinding[] = []
    const add = (
        rule: AuditRule,
        dimension: AuditDimension,
        severity: AuditSeverity,
        deduction: number,
        message: string,
    ) =>
        findings.push(
            finding({
                rule,
                dimension,
                severity,
                deduction,
                message,
                path: page.path,
            }),
        )

    if (frontmatter.error !== null)
        add(
            frontmatter.error === "closing --- not found"
                ? "frontmatter-unclosed"
                : "frontmatter-invalid",
            "metadata",
            "error",
            25,
            `Frontmatter could not be parsed: ${compactError(frontmatter.error)}.`,
        )

    const title = frontmatter.data.title
    const description = frontmatter.data.description
    const hasTitle =
        (typeof title === "string" && title.trim() !== "") ||
        metrics.headingLevels.includes(1)
    const hasDescription =
        typeof description === "string" && description.trim() !== ""

    if (title !== undefined && typeof title !== "string")
        add(
            "frontmatter-field-type",
            "metadata",
            "warning",
            8,
            'Frontmatter field "title" is not a string.',
        )
    if (description !== undefined && typeof description !== "string")
        add(
            "frontmatter-field-type",
            "metadata",
            "warning",
            8,
            'Frontmatter field "description" is not a string.',
        )

    if (page.kind === "page") {
        if (!hasTitle)
            add(
                "missing-title",
                "metadata",
                "warning",
                12,
                "No frontmatter title or level-one heading was found.",
            )
        if (!hasDescription) {
            add(
                "missing-description",
                "metadata",
                "warning",
                8,
                "No frontmatter description was found.",
            )
        } else if (
            typeof description === "string" &&
            (description.trim().length < 40 || description.trim().length > 160)
        ) {
            add(
                "weak-description",
                "metadata",
                "info",
                4,
                `Description is ${description.trim().length} characters; one specific sentence is easier for agents to use.`,
            )
        }
    }

    const h1Count = metrics.headingLevels.filter((level) => level === 1).length
    if (h1Count > 1)
        add(
            "multiple-h1",
            "agent-readability",
            "warning",
            8,
            `${h1Count} level-one headings were found.`,
        )
    if (metrics.words >= 250 && metrics.headings === 0)
        add(
            "no-headings-long",
            "agent-readability",
            "warning",
            10,
            `${metrics.words} words were found without a heading.`,
        )

    let headingSkips = 0
    let deepHeadings = 0
    for (const [index, level] of metrics.headingLevels.entries()) {
        const previous = index === 0 ? null : metrics.headingLevels[index - 1]
        if (previous !== null && level > previous + 1) headingSkips += 1
        if (level >= 5) deepHeadings += 1
    }
    if (headingSkips > 0)
        add(
            "heading-level-skip",
            "agent-readability",
            "warning",
            Math.min(10, headingSkips * 5),
            `${headingSkips} heading level jump(s) were found.`,
        )
    if (deepHeadings > 0)
        add(
            "deep-heading",
            "agent-readability",
            "info",
            4,
            `${deepHeadings} heading(s) are nested at level five or deeper.`,
        )
    if (metrics.maxSectionWords > 450)
        add(
            "long-unstructured-section",
            "agent-readability",
            "warning",
            8,
            `The longest section without a subheading is about ${metrics.maxSectionWords} words.`,
        )
    if (metrics.unlabeledCodeBlocks > 0)
        add(
            "unlabeled-code-block",
            "agent-readability",
            "warning",
            Math.min(8, metrics.unlabeledCodeBlocks * 4),
            `${metrics.unlabeledCodeBlocks} code block(s) have no language label.`,
        )
    if (metrics.maxCodeLines > 120)
        add(
            "oversized-code-block",
            "agent-readability",
            "warning",
            5,
            `The longest code block is ${metrics.maxCodeLines} lines.`,
        )
    if (metrics.imagesWithoutAlt > 0)
        add(
            "image-alt-missing",
            "agent-readability",
            "warning",
            Math.min(12, metrics.imagesWithoutAlt * 6),
            `${metrics.imagesWithoutAlt} image(s) have missing or empty alt text.`,
        )
    if (metrics.nonDescriptiveLinks > 0)
        add(
            "non-descriptive-link",
            "agent-readability",
            "warning",
            Math.min(8, metrics.nonDescriptiveLinks * 4),
            `${metrics.nonDescriptiveLinks} link(s) use vague text such as "here".`,
        )

    if (metrics.estimatedTokens > largePageTokens) {
        const ratio = metrics.estimatedTokens / largePageTokens
        const deduction = ratio >= 4 ? 20 : ratio >= 2 ? 15 : 10
        add(
            "large-page",
            "token-efficiency",
            "warning",
            deduction,
            `Estimated size is about ${metrics.estimatedTokens} tokens, above the ${largePageTokens}-token page budget.`,
        )
    }
    if (metrics.averageSentenceWords > 35)
        add(
            "long-sentences",
            "token-efficiency",
            "info",
            3,
            `Average sentence length is ${metrics.averageSentenceWords} words.`,
        )
    if (metrics.fillerPhrases >= 3)
        add(
            "filler-language",
            "token-efficiency",
            "warning",
            metrics.fillerPhrases >= 8 ? 8 : 4,
            `${metrics.fillerPhrases} filler phrase occurrence(s) were found.`,
        )
    if (metrics.repeatedSentences > 0)
        add(
            "repeated-content",
            "token-efficiency",
            "warning",
            Math.min(10, metrics.repeatedSentences * 3),
            `${metrics.repeatedSentences} sentence(s) repeat within the file.`,
        )

    return findings
}

function normalizeConfigPath(value: string): string {
    return value.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "")
}

function openapiIdFromPath(
    path: string,
    taken: ReadonlySet<string> = new Set(),
): string {
    const slugify = (value: string) =>
        value
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "")
    const withoutSpecExtension = (value: string) =>
        value.replace(OPENAPI_SPEC_EXTENSION, "")
    const filename = path.split("/").at(-1) ?? path
    const stem = slugify(
        withoutSpecExtension(filename).replace(/\.(openapi|swagger)$/i, ""),
    )
    const base =
        stem === "" || stem === "openapi" || stem === "swagger" ? "api" : stem
    if (!taken.has(base)) return base
    const pathSlug = slugify(withoutSpecExtension(path)) || "api"
    let id = pathSlug
    for (let suffix = 2; taken.has(id); suffix += 1)
        id = `${pathSlug}-${suffix}`
    return id
}

interface OpenapiNavigationModel {
    /** Values ingest accepts in a navigation node's `openapi` context. */
    contextAliases: Set<string>
    /** Generated document folders valid as navigation folder references. */
    folderPaths: Set<string>
}

function openapiObjectRef(
    value: unknown,
): { source: string; directory?: string } | null {
    if (!isRecord(value) || typeof value.source !== "string") return null
    return {
        source: value.source,
        ...(typeof value.directory === "string"
            ? { directory: value.directory }
            : {}),
    }
}

function collectOpenapiNavigationModel(
    config: Record<string, unknown>,
    openapiPaths: readonly string[],
): OpenapiNavigationModel {
    const existing = new Set(openapiPaths.map(normalizeConfigPath))
    const specs: { id: string; sourcePath: string; basePath: string | null }[] =
        []
    const seenSources = new Set<string>()
    const seenIds = new Set<string>()
    const addSpec = (input: {
        id?: string
        sourcePath: string
        basePath: string | null
    }) => {
        const sourcePath = normalizeConfigPath(input.sourcePath)
        if (!existing.has(sourcePath) || seenSources.has(sourcePath)) return
        let id: string
        if (input.id !== undefined) {
            if (seenIds.has(input.id)) return
            id = input.id
        } else {
            id = openapiIdFromPath(sourcePath, seenIds)
        }
        seenIds.add(id)
        seenSources.add(sourcePath)
        specs.push({
            id,
            sourcePath,
            basePath:
                input.basePath === null
                    ? null
                    : normalizeConfigPath(input.basePath),
        })
    }

    if (Array.isArray(config.openapi)) {
        for (const entry of config.openapi) {
            if (typeof entry === "string") {
                addSpec({
                    sourcePath: entry,
                    basePath: "api-reference",
                })
                continue
            }
            if (!isRecord(entry)) continue
            if (typeof entry.spec !== "string") continue
            addSpec({
                ...(typeof entry.id === "string" ? { id: entry.id } : {}),
                sourcePath: entry.spec,
                basePath:
                    typeof entry.path === "string"
                        ? entry.path
                        : "api-reference",
            })
        }
    }

    const addApiEntry = (entry: unknown) => {
        if (typeof entry === "string") {
            addSpec({ sourcePath: entry, basePath: "api-reference" })
            return
        }
        const objectRef = openapiObjectRef(entry)
        if (objectRef) {
            addSpec({
                sourcePath: objectRef.source,
                basePath: objectRef.directory ?? "api-reference",
            })
            return
        }
        if (!isRecord(entry) || typeof entry.spec !== "string") return
        addSpec({
            ...(typeof entry.id === "string" ? { id: entry.id } : {}),
            sourcePath: entry.spec,
            basePath:
                typeof entry.path === "string" ? entry.path : "api-reference",
        })
    }
    const navigationStringRefs: string[] = []
    const collectNavigationSpecRefs = (value: unknown) => {
        if (Array.isArray(value)) {
            for (const entry of value) collectNavigationSpecRefs(entry)
            return
        }
        if (!isRecord(value)) return
        for (const [key, entry] of Object.entries(value)) {
            if (key === "openapi") {
                const objectRef = openapiObjectRef(entry)
                if (objectRef) {
                    addSpec({
                        sourcePath: objectRef.source,
                        basePath: objectRef.directory ?? "api-reference",
                    })
                } else if (
                    typeof entry === "string" &&
                    OPENAPI_SPEC_EXTENSION.test(entry)
                )
                    navigationStringRefs.push(entry)
                continue
            }
            collectNavigationSpecRefs(entry)
        }
    }
    collectNavigationSpecRefs(config.navigation)

    if (isRecord(config.api)) {
        const apiOpenapi = config.api.openapi
        if (Array.isArray(apiOpenapi)) {
            for (const entry of apiOpenapi) addApiEntry(entry)
        } else if (apiOpenapi !== undefined) addApiEntry(apiOpenapi)
    }
    for (const sourcePath of navigationStringRefs)
        addSpec({ sourcePath, basePath: null })

    const conventionalSpecs = openapiPaths.filter((candidate) =>
        OPENAPI_SPEC_PATH.test(candidate),
    )
    for (const path of conventionalSpecs)
        addSpec({ sourcePath: path, basePath: null })

    const pending = specs.filter((spec) => spec.basePath === null)
    for (const spec of pending)
        spec.basePath =
            pending.length === 1 ? "api-reference" : `api-reference/${spec.id}`

    const contextAliases = new Set<string>()
    const folderPaths = new Set<string>()
    for (const spec of specs) {
        const source = normalizeConfigPath(spec.sourcePath)
        const sourceWithoutExtension = source.replace(
            OPENAPI_SPEC_EXTENSION,
            "",
        )
        const basenameWithoutExtension =
            sourceWithoutExtension.split("/").at(-1) ?? sourceWithoutExtension
        const basenameWithoutSpecSuffix = basenameWithoutExtension.replace(
            /\.(openapi|swagger)$/i,
            "",
        )
        for (const alias of [
            spec.id,
            spec.basePath ?? "",
            source,
            sourceWithoutExtension,
            basenameWithoutExtension,
            basenameWithoutSpecSuffix,
        ]) {
            const normalized = normalizeConfigPath(alias)
            if (normalized !== "") contextAliases.add(normalized)
        }
        if (spec.basePath !== null && spec.basePath !== "")
            folderPaths.add(normalizeConfigPath(spec.basePath))
    }
    return { contextAliases, folderPaths }
}

function collectNavigationReferences(
    value: unknown,
    openapiModel: OpenapiNavigationModel,
): { references: string[]; generated: boolean } {
    const references: string[] = []
    let generated = false
    const generatedPath = (reference: string) => {
        const normalized = normalizeConfigPath(reference)
        return [...openapiModel.folderPaths].some(
            (basePath) =>
                normalized === basePath ||
                normalized.startsWith(`${basePath}/`),
        )
    }
    const addReference = (raw: string, openapiContext: boolean) => {
        if (/^(?:[a-z][a-z\d+.-]*:|#)/iu.test(raw)) return
        const normalized = normalizePageReference(raw)
        if (normalized === "") return
        if (OPENAPI_OPERATION_REFERENCE.test(raw)) {
            if (openapiContext) generated = true
            else references.push(normalized)
            return
        }
        if (generatedPath(normalized)) {
            generated = true
            return
        }
        references.push(normalized)
    }
    const visit = (
        node: unknown,
        key: string | null,
        openapiContext: boolean,
    ) => {
        if (typeof node === "string") {
            if (key === "pages" || key === "page")
                addReference(node, openapiContext)
            return
        }
        if (Array.isArray(node)) {
            for (const item of node) visit(item, key, openapiContext)
            return
        }
        if (!isRecord(node)) return

        const objectRef = openapiObjectRef(node.openapi)
        const ownContext =
            objectRef?.source ??
            (typeof node.openapi === "string" ? node.openapi : null)
        const contextIsValid =
            ownContext !== null &&
            openapiModel.contextAliases.has(
                normalizeConfigPath(normalizePageReference(ownContext)),
            )
        const childContext =
            ownContext === null ? openapiContext : contextIsValid
        const pages = node.pages
        const groups = node.groups
        const hasPageChildren =
            (Array.isArray(pages) && pages.length > 0) ||
            (Array.isArray(groups) && groups.length > 0)
        if (contextIsValid && !hasPageChildren) generated = true
        if (typeof node.root === "string") addReference(node.root, childContext)
        if (typeof node.href === "string") addReference(node.href, childContext)

        for (const [childKey, child] of Object.entries(node)) {
            if (childKey === "root" || childKey === "href") continue
            visit(child, childKey, childContext)
        }
    }
    visit(value, null, false)
    return {
        references: [
            ...new Set(references.filter((reference) => reference !== "")),
        ],
        generated,
    }
}

function displayPath(root: string, path: string): string {
    const relativePath = relative(root, path)
    if (relativePath.startsWith("..")) return path
    return relativePath.split(sep).join("/")
}

async function auditConfig(input: {
    root: string
    explicitPath?: string
    navigationPages: readonly (readonly string[])[]
    openapiPaths: readonly string[]
    ignores: (path: string) => boolean
}): Promise<AuditConfigReport> {
    const docsPath = join(input.root, "docs.json")
    const mintPath = join(input.root, "mint.json")
    let path: string | null = null
    if (input.explicitPath !== undefined) {
        path = resolve(input.root, input.explicitPath)
        if (!(await pathExists(path)))
            throw new Error(
                `configuration file not found: ${input.explicitPath}`,
            )
    } else if ((await pathExists(docsPath)) && !input.ignores("docs.json")) {
        path = docsPath
    } else if ((await pathExists(mintPath)) && !input.ignores("mint.json")) {
        path = mintPath
    }

    if (path === null)
        return {
            status: "absent",
            path: null,
            format: null,
            score: null,
            findings: [],
        }

    const format = basename(path) === "mint.json" ? "mint.json" : "docs.json"
    const shownPath = displayPath(input.root, path)
    const configFindings: AuditFinding[] = []
    const add = (
        rule: AuditRule,
        severity: AuditSeverity,
        deduction: number,
        message: string,
    ) =>
        configFindings.push(
            finding({
                rule,
                dimension: "metadata",
                severity,
                deduction,
                message,
                path: shownPath,
            }),
        )
    const finish = (status: "parsed" | "invalid"): AuditConfigReport => ({
        status,
        path: shownPath,
        format,
        score: clampScore(
            100 -
                configFindings.reduce(
                    (total, item) => total + item.deduction,
                    0,
                ),
        ),
        findings: configFindings,
    })

    if (format === "mint.json")
        add(
            "legacy-mint-config",
            "info",
            0,
            "mint.json is being used as the legacy fallback configuration.",
        )
    if (basename(path) === "docs.json" && (await pathExists(mintPath)))
        add(
            "config-precedence",
            "info",
            0,
            "Both docs.json and mint.json exist; docs.json takes precedence.",
        )

    let parsed: unknown
    try {
        parsed = JSON.parse(await readFile(path, "utf8"))
    } catch (error) {
        add(
            "config-invalid-json",
            "error",
            40,
            `Configuration is not valid JSON: ${compactError(error)}.`,
        )
        return finish("invalid")
    }
    if (!isRecord(parsed)) {
        add(
            "config-not-object",
            "error",
            40,
            "Configuration JSON is not a top-level object.",
        )
        return finish("invalid")
    }

    if (typeof parsed.name !== "string" || parsed.name.trim() === "")
        add(
            "missing-site-name",
            "warning",
            12,
            "Top-level configuration field name is missing or empty.",
        )
    if (
        typeof parsed.description !== "string" ||
        parsed.description.trim() === ""
    )
        add(
            "missing-site-description",
            "warning",
            8,
            "Top-level configuration field description is missing or empty.",
        )
    else if (parsed.description.trim().length < 30)
        add(
            "weak-site-description",
            "info",
            4,
            "Top-level site description is shorter than 30 characters.",
        )

    const openapiModel = collectOpenapiNavigationModel(
        parsed,
        input.openapiPaths,
    )
    const navigationRefs = collectNavigationReferences(
        parsed.navigation,
        openapiModel,
    )
    const references = navigationRefs.references
    if (parsed.navigation === undefined || parsed.navigation === null) {
        add(
            "missing-navigation",
            "info",
            6,
            "No explicit navigation object was found.",
        )
    } else if (references.length === 0 && !navigationRefs.generated) {
        add(
            "navigation-empty",
            "warning",
            8,
            "The navigation configuration contains no local page references.",
        )
    } else {
        const allKeys = new Set(input.navigationPages.flat())
        const missing = references.filter(
            (reference) => !allKeys.has(reference),
        )
        if (missing.length > 0)
            add(
                "navigation-page-missing",
                "error",
                Math.min(15, missing.length * 5),
                `Navigation references ${missing.length} missing page(s): ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", …" : ""}.`,
            )
    }

    const markdown = isRecord(parsed.markdown) ? parsed.markdown : null
    const instructions = markdown?.instructions
    const hasInstructions =
        typeof instructions === "string"
            ? instructions.trim() !== ""
            : Array.isArray(instructions) &&
              instructions.some(
                  (instruction) =>
                      typeof instruction === "string" &&
                      instruction.trim() !== "",
              )
    if (!hasInstructions)
        add(
            "missing-agent-instructions",
            "info",
            4,
            "markdown.instructions is missing or empty.",
        )
    if (markdown?.schema === true && typeof parsed.$schema !== "string")
        add(
            "markdown-schema-mismatch",
            "warning",
            4,
            "markdown.schema is true but no top-level $schema string exists.",
        )

    const contextual = isRecord(parsed.contextual) ? parsed.contextual : null
    const options = contextual?.options
    if (!Array.isArray(options) || options.length === 0)
        add(
            "missing-contextual-actions",
            "info",
            2,
            "contextual.options is missing or empty.",
        )
    const metadata = isRecord(parsed.metadata) ? parsed.metadata : null
    if (metadata?.timestamp !== true)
        add(
            "missing-timestamps",
            "info",
            2,
            "metadata.timestamp is not enabled.",
        )

    return finish("parsed")
}

function mean(values: readonly number[]): number {
    if (values.length === 0) return 100
    return values.reduce((total, value) => total + value, 0) / values.length
}

/**
 * Audit a local documentation tree without network access. The score is a
 * deterministic lint score built from explicit rule deductions, not a model
 * quality judgment or a tokenizer-exact measurement.
 */
export async function auditDocsTree(
    rootInput: string,
    options: Partial<AuditOptions> = {},
): Promise<AuditReport> {
    const resolvedOptions = { ...DEFAULT_AUDIT_OPTIONS, ...options }
    const root = resolve(rootInput)
    if (!(await stat(root)).isDirectory())
        throw new Error(`${rootInput} is not a directory`)
    const scan = await scanDocsTree(root)
    const pages = await readSourcePages(root, scan.markdownPaths)
    if (!pages.some((page) => page.kind === "page"))
        throw new Error("no Markdown or MDX pages found in the docs tree")
    const navigationPages: string[][] = []

    const pendingFiles: Array<{
        path: string
        kind: "page" | "snippet"
        agentRendition: string | null
        metrics: InternalMetrics
        findings: AuditFinding[]
    }> = []
    const paragraphOwners = new Map<string, Set<string>>()
    for (const page of pages) {
        const parsed = parseFrontmatter(page.content)
        const agentParsed =
            page.agentContent === null
                ? null
                : parseFrontmatter(page.agentContent)
        const metrics = measureBody(agentParsed?.body ?? parsed.body)
        if (page.kind === "page")
            navigationPages.push(pageLookupKeys(page.path))
        for (const signature of metrics.paragraphSignatures) {
            const owners = paragraphOwners.get(signature) ?? new Set<string>()
            owners.add(page.path)
            paragraphOwners.set(signature, owners)
        }
        pendingFiles.push({
            path: page.path,
            kind: page.kind,
            agentRendition: page.agentRendition,
            metrics,
            findings: addFileFindings({
                page,
                frontmatter: parsed,
                metrics,
                largePageTokens: resolvedOptions.largePageTokens,
            }),
        })
    }

    const files: AuditFileReport[] = pendingFiles.map((file) => {
        const duplicateCount = file.metrics.paragraphSignatures.filter(
            (signature) => (paragraphOwners.get(signature)?.size ?? 0) > 1,
        ).length
        file.metrics.duplicateParagraphs = duplicateCount
        if (duplicateCount > 0)
            file.findings.push(
                finding({
                    rule: "duplicate-paragraph",
                    dimension: "token-efficiency",
                    severity: "warning",
                    deduction: Math.min(12, duplicateCount * 6),
                    message: `${duplicateCount} substantial paragraph(s) also appear in another audited file.`,
                    path: file.path,
                }),
            )
        const dimensions = dimensionScores(file.findings)
        return {
            path: file.path,
            kind: file.kind,
            agentRendition: file.agentRendition,
            score: weightedScore(dimensions),
            dimensions,
            metrics: publicMetrics(file.metrics),
            findings: file.findings,
        }
    })

    const config = await auditConfig({
        root,
        explicitPath: options.configPath,
        navigationPages,
        openapiPaths: scan.openapiPaths,
        ignores: scan.ignores,
    })
    const treeFindings: AuditFinding[] = []
    for (const path of scan.metaPaths) {
        let invalidMessage: string | null = null
        try {
            const parsed = JSON.parse(await readFile(join(root, path), "utf8"))
            if (!isRecord(parsed)) {
                invalidMessage = "meta.json is not a top-level object"
            } else if (
                parsed.pages !== undefined &&
                (!Array.isArray(parsed.pages) ||
                    parsed.pages.some((page) => typeof page !== "string"))
            ) {
                invalidMessage = "meta.json pages must be an array of strings"
            } else if (
                invalidMetaString(parsed.title, 255) ||
                invalidMetaString(parsed.description, 2000) ||
                invalidMetaString(parsed.icon, 255) ||
                invalidMetaString(parsed.pagesIndex) ||
                invalidMetaString(parsed[`${CONFIG_EXTENSION_KEY}-version`]) ||
                invalidMetaBoolean(parsed.root) ||
                invalidMetaBoolean(parsed.defaultOpen) ||
                invalidMetaBoolean(parsed.collapsible) ||
                invalidMetaBoolean(
                    parsed[`${CONFIG_EXTENSION_KEY}-version-default`],
                )
            ) {
                invalidMessage =
                    "meta.json contains a field with an invalid type or length"
            }
        } catch (error) {
            invalidMessage = `meta.json is not valid JSON: ${compactError(error)}`
        }
        if (invalidMessage !== null)
            treeFindings.push(
                finding({
                    rule: "meta-json-invalid",
                    dimension: "metadata",
                    severity: "error",
                    deduction: 10,
                    message: `${invalidMessage}.`,
                    path,
                }),
            )
    }

    const tokenWeights = files.map((file) =>
        Math.max(1, file.metrics.estimatedTokens),
    )
    const tokenWeightTotal = tokenWeights.reduce(
        (total, weight) => total + weight,
        0,
    )
    const tokenEfficiency = clampScore(
        tokenWeightTotal === 0
            ? 100
            : files.reduce(
                  (total, file, index) =>
                      total +
                      file.dimensions["token-efficiency"] *
                          (tokenWeights[index] ?? 1),
                  0,
              ) / tokenWeightTotal,
    )
    const readabilityWeights = files.map((file) =>
        Math.max(1, file.metrics.words),
    )
    const readabilityWeightTotal = readabilityWeights.reduce(
        (total, weight) => total + weight,
        0,
    )
    const readability = clampScore(
        readabilityWeightTotal === 0
            ? 100
            : files.reduce(
                  (total, file, index) =>
                      total +
                      file.dimensions["agent-readability"] *
                          (readabilityWeights[index] ?? 1),
                  0,
              ) / readabilityWeightTotal,
    )
    const fileMetadata = mean(files.map((file) => file.dimensions.metadata))
    const metadataBase =
        files.length === 0
            ? (config.score ?? 100)
            : config.score === null
              ? fileMetadata
              : fileMetadata * 0.7 + config.score * 0.3
    const treeMetadataDeduction = treeFindings
        .filter((item) => item.dimension === "metadata")
        .reduce((total, item) => total + item.deduction, 0)
    const dimensions: Record<AuditDimension, number> = {
        "token-efficiency": tokenEfficiency,
        "agent-readability": readability,
        metadata: clampScore(metadataBase - treeMetadataDeduction),
    }
    const allFindings = [
        ...config.findings,
        ...treeFindings,
        ...files.flatMap((file) => file.findings),
    ]
    const words = files.reduce((total, file) => total + file.metrics.words, 0)
    const estimatedTokens = files.reduce(
        (total, file) => total + file.metrics.estimatedTokens,
        0,
    )
    const fillerPhrases = files.reduce(
        (total, file) => total + file.metrics.fillerPhrases,
        0,
    )
    const severityCount = (severity: AuditSeverity) =>
        allFindings.filter((item) => item.severity === severity).length
    const totalSentences = files.reduce(
        (total, file) => total + file.metrics.sentences,
        0,
    )
    const totalSentenceWords = files.reduce(
        (total, file) =>
            total + file.metrics.averageSentenceWords * file.metrics.sentences,
        0,
    )

    return {
        schemaVersion: AUDIT_SCHEMA_VERSION,
        tool: "margin-audit",
        root,
        score: weightedScore(dimensions),
        dimensions,
        summary: {
            filesAudited: files.filter((file) => file.kind === "page").length,
            snippetsAudited: files.filter((file) => file.kind === "snippet")
                .length,
            findings: allFindings.length,
            errors: severityCount("error"),
            warnings: severityCount("warning"),
            info: severityCount("info"),
            words,
            estimatedTokens,
            averageSentenceWords:
                totalSentences === 0
                    ? 0
                    : roundTenth(totalSentenceWords / totalSentences),
            fillerPhrasesPerThousandWords:
                words === 0 ? 0 : roundTenth((fillerPhrases / words) * 1000),
            repeatedSentences: files.reduce(
                (total, file) => total + file.metrics.repeatedSentences,
                0,
            ),
            duplicateParagraphs: files.reduce(
                (total, file) => total + file.metrics.duplicateParagraphs,
                0,
            ),
        },
        config,
        files,
        findings: allFindings,
        scoring: {
            version: 1,
            tokenEstimate:
                "Estimated tokens are ceil(Markdown source characters / 4), including code but excluding frontmatter; this is a stable size heuristic, not a tokenizer-specific count.",
            formula:
                "Overall score = round(0.35 × token-efficiency + 0.40 × agent-readability + 0.25 × metadata). Each dimension starts at 100 and subtracts the documented rule deductions; file scores use the same weights. Aggregate token efficiency weights files by estimated size, agent readability weights files by word count, and metadata combines file metadata with configuration metadata when a config exists.",
            dimensionWeights: DIMENSION_WEIGHTS,
        },
    }
}
