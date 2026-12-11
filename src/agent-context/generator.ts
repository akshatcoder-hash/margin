import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { parse as parseYaml } from "yaml"
import { errorCode } from "../lib/error-code.ts"

export type AgentDocsPage = {
    path: string
    slug: string
    title: string
    description?: string
}

export type AgentDocsScan = {
    root: string
    siteName: string
    configFile: "docs.json" | "mint.json" | null
    pages: AgentDocsPage[]
    navigationOrder: string[]
}

export const AGENT_CONTEXT_PATHS = {
    cursorRules: ".cursorrules",
    maintenancePrompt: ".agents/prompts/margin-docs-maintenance.md",
    migrationReviewPrompt: ".agents/prompts/margin-migration-review.md",
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function slugFor(path: string): string {
    return path.replace(/\.mdx?$/i, "").replace(/\/index$/i, "") || "index"
}

function fallbackTitle(path: string): string {
    const slug = slugFor(path)
    const leaf = slug.split("/").pop() || slug
    return leaf
        .split(/[-_]+/)
        .filter(Boolean)
        .map((part) => part[0]?.toUpperCase() + part.slice(1))
        .join(" ")
}

function parseFrontmatter(body: string): Record<string, unknown> {
    const block = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(body)
    if (!block) return {}
    try {
        const parsed: unknown = parseYaml(block[1] ?? "")
        return isRecord(parsed) ? parsed : {}
    } catch {
        return {}
    }
}

function firstHeading(body: string): string | null {
    const match = /^#\s+(.+?)\s*$/m.exec(body)
    return match?.[1] ?? null
}

async function listDocumentationPages(root: string): Promise<string[]> {
    const pages: string[] = []
    const pending = [root]
    for (let current = pending.pop(); current; current = pending.pop()) {
        for (const entry of await readdir(current, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (entry.name === "node_modules" || entry.name.startsWith("."))
                    continue
                pending.push(join(current, entry.name))
                continue
            }
            if (!entry.isFile() || !/\.mdx?$/i.test(entry.name)) continue
            if (/\.agent\.md$/i.test(entry.name)) continue
            const full = join(current, entry.name)
            pages.push(
                full
                    .slice(root.length + 1)
                    .split("\\")
                    .join("/"),
            )
        }
    }
    return pages.sort((a, b) => a.localeCompare(b))
}

function collectStrings(value: unknown, output: string[] = []): string[] {
    if (typeof value === "string") output.push(value)
    else if (Array.isArray(value))
        for (const item of value) collectStrings(item, output)
    else if (isRecord(value))
        for (const item of Object.values(value)) collectStrings(item, output)
    return output
}

async function readConfig(root: string): Promise<{
    configFile: "docs.json" | "mint.json" | null
    config: Record<string, unknown>
}> {
    for (const configFile of ["docs.json", "mint.json"] as const) {
        let body: string
        try {
            body = await readFile(join(root, configFile), "utf8")
        } catch (error) {
            if (errorCode(error) === "ENOENT") continue
            throw error
        }
        const parsed: unknown = JSON.parse(body)
        if (!isRecord(parsed))
            throw new Error(`${configFile} must contain a JSON object.`)
        return { configFile, config: parsed }
    }
    return { configFile: null, config: {} }
}

/** Scan a docs tree into deterministic metadata used by every generated file. */
export async function scanAgentDocs(rootInput: string): Promise<AgentDocsScan> {
    const root = resolve(rootInput)
    const { configFile, config } = await readConfig(root)
    const pages: AgentDocsPage[] = []
    for (const path of await listDocumentationPages(root)) {
        const body = await readFile(join(root, path), "utf8")
        const frontmatter = parseFrontmatter(body)
        const title =
            typeof frontmatter.title === "string"
                ? frontmatter.title
                : (firstHeading(body) ?? fallbackTitle(path))
        const description =
            typeof frontmatter.description === "string"
                ? frontmatter.description
                : undefined
        pages.push({ path, slug: slugFor(path), title, description })
    }

    return {
        root,
        siteName:
            typeof config.name === "string" && config.name.trim().length > 0
                ? config.name
                : "Documentation",
        configFile,
        pages,
        navigationOrder: collectStrings(config.navigation),
    }
}

function normalizeNavigationSlug(value: string): string {
    return value
        .replace(/^\/+/, "")
        .replace(/\.mdx?$/i, "")
        .replace(/\/index$/i, "")
}

function orderedPages(scan: AgentDocsScan): AgentDocsPage[] {
    const rank = new Map<string, number>()
    scan.navigationOrder.forEach((value, index) => {
        const normalized = normalizeNavigationSlug(value)
        if (!rank.has(normalized)) rank.set(normalized, index)
    })
    return [...scan.pages].sort((a, b) => {
        const aRank = rank.get(a.slug) ?? Number.MAX_SAFE_INTEGER
        const bRank = rank.get(b.slug) ?? Number.MAX_SAFE_INTEGER
        return aRank - bRank || a.path.localeCompare(b.path)
    })
}

function pageList(scan: AgentDocsScan, limit = 8): string[] {
    return orderedPages(scan)
        .slice(0, limit)
        .map(
            (page) =>
                `- \`${page.path}\` — ${page.title}${page.description ? `: ${page.description}` : ""}`,
        )
}

function configRule(scan: AgentDocsScan): string {
    if (scan.configFile === "mint.json")
        return "- Keep `mint.json` valid while the migration retains legacy input; do not rename it unless the migration output already contains `docs.json`."
    if (scan.configFile === "docs.json")
        return "- Keep `docs.json` valid JSON and preserve existing keys unless the documentation change intentionally removes a feature."
    return "- No `docs.json` or `mint.json` was detected; do not invent configuration values that are not present in the source tree."
}

/** Render the legacy Cursor rules file with deterministic, repo-specific facts. */
export function renderCursorRules(scan: AgentDocsScan): string {
    return [
        `# ${scan.siteName} documentation rules`,
        "",
        "You are editing a Mintlify-compatible documentation tree published with Margin.",
        "Optimize for accurate, concise documentation that both readers and AI agents can use.",
        "",
        "## Repository facts",
        "",
        `- Site name: ${scan.siteName}`,
        `- Config: ${scan.configFile ?? "none detected"}`,
        `- Documentation pages: ${scan.pages.length}`,
        "",
        "Important pages:",
        ...(scan.pages.length > 0
            ? pageList(scan)
            : [
                  "- No Markdown or MDX pages were detected when this file was generated.",
              ]),
        "",
        "## Rules",
        "",
        configRule(scan),
        "- Preserve YAML frontmatter and existing page slugs unless the user explicitly asks for a rename or redirect.",
        "- Use Mintlify/Margin-compatible MDX components already present in the tree; do not invent component props or imports.",
        "- Keep local links, images, snippets, and OpenAPI references relative to the documentation root.",
        "- Do not fabricate product behavior, commands, endpoints, credentials, dates, or support commitments.",
        "- Prefer concise headings, task-oriented sections, and complete examples that can be copied and run.",
        "- When published with Margin, agents can consume pages as `.md`, discover the corpus through `/llms.txt`, and use `/AGENTS.md`; write pages so those Markdown renditions remain useful.",
        "- Never commit secrets, tokens, private customer data, or generated binary assets unless the user explicitly asks for the asset.",
        "- After editing docs, validate JSON, frontmatter, links, images, and MDX syntax before presenting the change as complete.",
        "",
    ].join("\n")
}

/** Render the reusable documentation-maintenance agent prompt. */
export function renderMaintenancePrompt(scan: AgentDocsScan): string {
    return [
        "---",
        "name: maintain-margin-docs",
        `description: ${JSON.stringify(`Maintain the ${scan.siteName} documentation tree without breaking Margin or Mintlify compatibility.`)}`,
        "---",
        "",
        `# Maintain ${scan.siteName} documentation`,
        "",
        "You are updating a Mintlify-compatible documentation tree published with Margin. Work only on the requested documentation change and keep the tree machine-readable.",
        "",
        "## Context",
        "",
        `- Primary configuration: ${scan.configFile ?? "none detected"}`,
        `- Known documentation pages: ${scan.pages.length}`,
        "",
        "Key pages:",
        ...pageList(scan),
        "",
        "## Procedure",
        "",
        "1. Read the target page, its frontmatter, nearby pages in the same navigation group, and the relevant `docs.json`/`mint.json` section before editing.",
        "2. Make the smallest documentation change that answers the request. Preserve established terminology, slugs, ordering, and component usage.",
        "3. Update navigation, redirects, or related pages only when the requested content change requires it.",
        "4. Validate frontmatter YAML, JSON syntax, local links, asset paths, MDX component names and props, and copyable command examples.",
        "5. Report exactly what changed and any validation you could not run. Do not claim rendering or publishing succeeded unless it was exercised.",
        "",
        "## Non-negotiable constraints",
        "",
        "- Do not fabricate behavior, product capabilities, endpoints, commands, or dates.",
        "- Do not add secrets or private customer data.",
        "- Do not restructure the documentation tree as a side effect.",
        "- Do not remove human-needed accuracy warnings to make agent output cleaner.",
        "",
    ].join("\n")
}

/** Render the reusable migration-review agent prompt. */
export function renderMigrationReviewPrompt(scan: AgentDocsScan): string {
    return [
        "---",
        "name: review-margin-migration",
        `description: ${JSON.stringify(`Review the ${scan.siteName} Mintlify-to-Margin migration output before merge.`)}`,
        "---",
        "",
        `# Review the ${scan.siteName} Margin migration`,
        "",
        "You are reviewing migrated documentation output. Your job is to find correctness and publishing risks, not to rewrite the migration.",
        "",
        "## Source facts captured at generation time",
        "",
        `- Config format: ${scan.configFile ?? "none detected"}`,
        `- Documentation pages: ${scan.pages.length}`,
        "",
        "Pages expected in the migrated tree:",
        ...pageList(scan, 12),
        "",
        "## Review checklist",
        "",
        "1. Compare `docs.json` or `mint.json` against the migration summary. Confirm intentional field mappings and call out ignored or unsupported settings.",
        "2. Check that every expected Markdown/MDX page still exists under the same public slug, or that a redirect covers a deliberate rename.",
        "3. Inspect frontmatter, relative links, images, snippets, OpenAPI references, and MDX components for migration corruption.",
        "4. Review `.cursorrules` and `.agents/prompts/` as generated convenience files; do not treat them as evidence that the docs render.",
        "5. Require real ingest/build validation before merge. Distinguish migration warnings accepted by a human from errors that still block publishing.",
        "6. Confirm the pull request does not auto-merge, does not rewrite the source branch directly, and does not include secrets or credentials.",
        "",
        "Report findings as blocking or non-blocking, with file paths and exact evidence.",
        "",
    ].join("\n")
}

/** Render every generated agent-context file as path => content. */
export function renderAgentContextFiles(
    scan: AgentDocsScan,
): Record<string, string> {
    return {
        [AGENT_CONTEXT_PATHS.cursorRules]: renderCursorRules(scan),
        [AGENT_CONTEXT_PATHS.maintenancePrompt]: renderMaintenancePrompt(scan),
        [AGENT_CONTEXT_PATHS.migrationReviewPrompt]:
            renderMigrationReviewPrompt(scan),
    }
}

/** Write generated context into a migration output tree or docs repository. */
export async function writeAgentContextFiles(
    root: string,
    outputRoot = root,
): Promise<string[]> {
    const scan = await scanAgentDocs(root)
    const files = renderAgentContextFiles(scan)
    for (const [path, content] of Object.entries(files)) {
        const full = join(resolve(outputRoot), path)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, content, "utf8")
    }
    return Object.keys(files).sort((a, b) => a.localeCompare(b))
}
