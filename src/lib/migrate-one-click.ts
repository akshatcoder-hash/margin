import {
    gte,
    type infer as Infer,
    int,
    minLength,
    object,
    optional,
    regex,
    string,
    unknown,
} from "zod/mini"

export const MIGRATION_WORKFLOW_FILE = "mintlify-migration.yml"
export const LARGE_PAGE_TOKEN_BUDGET = 2400
export const APPROX_CHARS_PER_TOKEN = 4

const repoNamePattern = /^[A-Za-z0-9_.-]+$/
const ownerNamePattern = /^[A-Za-z0-9-]+$/

export const gitHubRepoRefSchema = object({
    owner: string().check(regex(ownerNamePattern)),
    repo: string().check(regex(repoNamePattern)),
})
export type GitHubRepoRef = Infer<typeof gitHubRepoRefSchema>

export const treeEntrySchema = object({
    path: string(),
    type: string(),
    size: optional(int().check(gte(0))),
})
export type MigrationTreeEntry = Infer<typeof treeEntrySchema>

export type MigrationFinding = {
    severity: "info" | "warning" | "error"
    code: string
    message: string
    path?: string
}

export type MigrationPreview = {
    version: 1
    fixture: boolean
    generatedAt: string
    repo: {
        owner: string
        repo: string
        defaultBranch: string
        url: string | null
    }
    source: {
        path: string
        platform: "mintlify" | "docusaurus" | null
        configFile: string | null
        legacyMintJson: boolean
        ambiguous: boolean
    }
    migration: {
        previewOnly: true
        command: string
        auditCommand: string
        transformations: string[]
        files: {
            pages: number
            assets: number
            totalBytes: number
        }
    }
    audit: {
        score: number
        largePageBudgetTokens: number
        estimatedTokens: number
        tokenEstimateExact: false
        findings: MigrationFinding[]
        gate: {
            failUnder: number
            passed: boolean
        }
    }
    workflow: {
        file: string
        manualUrl: string
        installed: boolean
        dispatchInputs: {
            "source-path": string
            "target-path": string
            "base-branch": string
        }
    }
}

/** Accepts `owner/repo` or a GitHub repository URL, including URLs with a
 * trailing `.git` or an extra `/tree/...` path. */
export function parseGitHubRepoInput(input: string): GitHubRepoRef | null {
    const value = input.trim().replace(/\/+$/, "")
    if (!value) return null

    const direct = value.match(/^([^/\s]+)\/([^/\s]+)$/)
    const candidate = direct
        ? { owner: direct[1], repo: direct[2] }
        : (() => {
              try {
                  const url = new URL(value)
                  if (url.hostname !== "github.com") return null
                  const parts = url.pathname.split("/").filter(Boolean)
                  if (parts.length < 2) return null
                  return { owner: parts[0], repo: parts[1] }
              } catch {
                  return null
              }
          })()
    if (!candidate) return null

    const repo = candidate.repo.replace(/\.git$/i, "")
    const parsed = gitHubRepoRefSchema.safeParse({
        owner: candidate.owner,
        repo,
    })
    return parsed.success ? parsed.data : null
}

export function workflowManualUrl(ref: GitHubRepoRef): string {
    return `https://github.com/${ref.owner}/${ref.repo}/actions/workflows/${MIGRATION_WORKFLOW_FILE}`
}

export function workflowActionsUrl(ref: GitHubRepoRef): string {
    return `https://github.com/${ref.owner}/${ref.repo}/actions`
}

export function repoWebUrl(ref: GitHubRepoRef): string {
    return `https://github.com/${ref.owner}/${ref.repo}`
}

function migrateUrl(origin: string, ref: GitHubRepoRef): string {
    return `${origin.replace(/\/+$/, "")}/migrate?repo=${encodeURIComponent(`${ref.owner}/${ref.repo}`)}`
}

export function badgeSnippets(
    origin: string,
    ref: GitHubRepoRef,
): { markdown: string; html: string; imageUrl: string; targetUrl: string } {
    const targetUrl = migrateUrl(origin, ref)
    const imageUrl = `${origin.replace(/\/+$/, "")}/api/migrate/badge.svg`
    return {
        imageUrl,
        targetUrl,
        markdown: `[![Migrate to Margin](${imageUrl})](${targetUrl})`,
        html: `<a href="${targetUrl}"><img src="${imageUrl}" alt="Migrate to Margin"></a>`,
    }
}

function inDirectory(path: string, directory: string): boolean {
    return directory === "" || path.startsWith(`${directory}/`)
}

function pageLike(path: string): boolean {
    return /\.(md|mdx)$/i.test(path)
}

function assetLike(path: string): boolean {
    return /\.(png|jpe?g|gif|webp|avif|svg|mp4|webm|pdf|zip)$/i.test(path)
}

const DOCUSAURUS_CONFIG_NAMES = new Set([
    "docusaurus.config.js",
    "docusaurus.config.mjs",
    "docusaurus.config.ts",
    "docusaurus.config.cjs",
])

function isSourceConfigName(name: string): boolean {
    return (
        name === "docs.json" ||
        name === "mint.json" ||
        DOCUSAURUS_CONFIG_NAMES.has(name)
    )
}

function sourceCandidates(entries: MigrationTreeEntry[]): string[] {
    const names = new Set(
        entries
            .filter((entry) => entry.type === "blob")
            .map((entry) => entry.path),
    )
    for (const path of names) {
        if (!path.includes("/") && isSourceConfigName(path)) return [""]
    }
    const firstLevel = new Map<string, boolean>()
    for (const path of names) {
        const parts = path.split("/")
        if (parts.length !== 2) continue
        if (isSourceConfigName(parts[1])) firstLevel.set(parts[0], true)
    }
    return [...firstLevel.keys()].sort()
}

function configFileIn(entries: MigrationTreeEntry[], sourcePath: string) {
    const prefix = sourcePath ? `${sourcePath}/` : ""
    const priority = [
        "docs.json",
        "mint.json",
        "docusaurus.config.js",
        "docusaurus.config.mjs",
        "docusaurus.config.ts",
        "docusaurus.config.cjs",
    ]
    for (const name of priority)
        if (entries.some((entry) => entry.path === `${prefix}${name}`))
            return `${prefix}${name}`
    return null
}

function platformForConfigFile(
    configFile: string | null,
): "mintlify" | "docusaurus" | null {
    if (!configFile) return null
    return /(^|\/)docusaurus\.config\.(js|mjs|ts|cjs)$/.test(configFile)
        ? "docusaurus"
        : "mintlify"
}

function hasConfigDescription(config: unknown): boolean {
    const parsed = object({
        description: optional(string().check(minLength(1))),
    }).safeParse(config)
    return Boolean(parsed.success && parsed.data.description)
}

function hasConfigTagline(config: unknown): boolean {
    const parsed = object({
        tagline: optional(string().check(minLength(1))),
    }).safeParse(config)
    return Boolean(parsed.success && parsed.data.tagline)
}

function hasNavigation(config: unknown): boolean {
    const parsed = object({ navigation: optional(unknown()) }).safeParse(config)
    return Boolean(parsed.success && parsed.data.navigation !== undefined)
}

export function estimateTokens(bytes: number): number {
    return Math.ceil(bytes / APPROX_CHARS_PER_TOKEN)
}

export function buildMigrationPreview(input: {
    ref: GitHubRepoRef
    defaultBranch: string
    entries: MigrationTreeEntry[]
    config: unknown
    truncated?: boolean
    fixture?: boolean
    generatedAt?: string
}): MigrationPreview {
    const entries = input.entries.filter((entry) => entry.type === "blob")
    const candidates = sourceCandidates(entries)
    const sourcePath = candidates.length === 1 ? candidates[0] : ""
    const ambiguous = candidates.length > 1
    const configFile = configFileIn(entries, sourcePath)
    const platform = platformForConfigFile(configFile)
    const legacyMintJson = configFile?.endsWith("mint.json") ?? false
    const prefix = sourcePath ? `${sourcePath}/` : ""
    const docusaurusDocsRoot = `${prefix}docs`
    const contentRoot =
        platform === "docusaurus" &&
        entries.some((entry) => entry.path.startsWith(`${docusaurusDocsRoot}/`))
            ? docusaurusDocsRoot
            : sourcePath
    const docusaurusStaticRoot = `${prefix}static`
    const sourceEntries = entries.filter(
        (entry) =>
            inDirectory(entry.path, contentRoot) ||
            (platform === "docusaurus" &&
                inDirectory(entry.path, docusaurusStaticRoot)),
    )
    const pages = sourceEntries.filter((entry) => pageLike(entry.path))
    const assets = sourceEntries.filter((entry) => assetLike(entry.path))
    const totalBytes = pages.reduce(
        (total, entry) => total + (entry.size ?? 0),
        0,
    )
    const largeByteBudget = LARGE_PAGE_TOKEN_BUDGET * APPROX_CHARS_PER_TOKEN
    const largePages = pages.filter(
        (entry) => (entry.size ?? 0) > largeByteBudget,
    )

    const findings: MigrationFinding[] = []
    if (ambiguous) {
        findings.push({
            severity: "error",
            code: "source_ambiguous",
            message:
                "More than one first-level docs root was found. Pass source-path explicitly before running the workflow.",
        })
    }
    if (!configFile) {
        findings.push({
            severity: "error",
            code: "config_missing",
            message:
                "No docs.json, mint.json, or docusaurus.config.* file was found at the repository root or in exactly one first-level directory.",
        })
    }
    if (legacyMintJson) {
        findings.push({
            severity: "warning",
            code: "legacy_mint_json",
            message:
                "The migration will convert the lone legacy mint.json to docs.json in the output tree.",
            path: configFile ?? undefined,
        })
    }
    if (pages.length === 0) {
        findings.push({
            severity: "error",
            code: "pages_missing",
            message:
                "No Markdown or MDX pages were found under the detected documentation root.",
        })
    }
    for (const page of largePages.slice(0, 3)) {
        findings.push({
            severity: "warning",
            code: "large_page",
            message: `This page is approximately ${estimateTokens(page.size ?? 0).toLocaleString()} tokens by byte size, above the ${LARGE_PAGE_TOKEN_BUDGET.toLocaleString()}-token audit budget.`,
            path: page.path,
        })
    }
    if (largePages.length > 3) {
        findings.push({
            severity: "warning",
            code: "large_pages_total",
            message: `${largePages.length} pages exceed the large-page budget; the audit CLI reports the complete list.`,
        })
    }
    const configHasDescription =
        platform === "docusaurus"
            ? hasConfigTagline(input.config)
            : hasConfigDescription(input.config)
    if (!configHasDescription) {
        findings.push({
            severity: "warning",
            code: "metadata_description_missing",
            message:
                "The docs configuration has no top-level description, so generated indexes and agents lose useful site context.",
            path: configFile ?? undefined,
        })
    }
    const configHasNavigation =
        platform === "docusaurus"
            ? entries.some((entry) =>
                  /(^|\/)sidebars\.(js|ts|mjs|cjs)$/.test(entry.path),
              )
            : hasNavigation(input.config)
    if (!configHasNavigation) {
        findings.push({
            severity: "warning",
            code: "navigation_missing",
            message:
                "No explicit navigation block was found. Margin can infer navigation, but agents receive weaker structure.",
            path: configFile ?? undefined,
        })
    }
    if (input.truncated) {
        findings.push({
            severity: "warning",
            code: "github_tree_truncated",
            message:
                "GitHub truncated the recursive tree response. This preview undercounts large documentation repositories.",
        })
    }
    findings.push({
        severity: "info",
        code: "static_preview",
        message:
            "This is a static preview from repository metadata. The migration CLI performs the real conversion and compile validation; the audit CLI performs the full content audit.",
    })

    let score = 100
    if (!configFile) score -= 35
    if (pages.length === 0) score -= 30
    if (ambiguous) score -= 15
    score -= Math.min(30, largePages.length * 8)
    if (legacyMintJson) score -= 5
    if (!configHasDescription) score -= 6
    if (!configHasNavigation) score -= 6
    if (input.truncated) score -= 5
    score = Math.max(0, Math.min(100, Math.round(score)))

    return {
        version: 1,
        fixture: input.fixture === true,
        generatedAt: input.generatedAt ?? new Date().toISOString(),
        repo: {
            owner: input.ref.owner,
            repo: input.ref.repo,
            defaultBranch: input.defaultBranch,
            url: input.fixture ? null : repoWebUrl(input.ref),
        },
        source: {
            path: sourcePath,
            platform,
            configFile,
            legacyMintJson,
            ambiguous,
        },
        migration: {
            previewOnly: true,
            command:
                platform === "docusaurus"
                    ? "bun run migrate:docusaurus -- --source <dir> --out <dir> --json <report>"
                    : "bun run migrate:mintlify -- --source <dir> --out <dir> --json <report>",
            auditCommand:
                "margin audit [docs-dir] [--format human|json] [--fail-under <0-100>]",
            transformations: [
                platform === "docusaurus"
                    ? `Convert Docusaurus Markdown, sidebars, config, and static assets from ${contentRoot || "./"} without modifying the source repository`
                    : `Copy the publishable documentation tree from ${prefix || "./"} without modifying the source repository`,
                ...(legacyMintJson
                    ? ["Convert the lone legacy mint.json to docs.json"]
                    : []),
                ...(platform === "docusaurus"
                    ? [
                          "Convert Docusaurus admonitions, tabs, links, slugs, and redirects to Margin equivalents",
                      ]
                    : []),
                "Validate the converted tree with Margin's compileDocs ingest compiler",
                "Write a versioned migration report for the pull request summary",
            ],
            files: {
                pages: pages.length,
                assets: assets.length,
                totalBytes,
            },
        },
        audit: {
            score,
            largePageBudgetTokens: LARGE_PAGE_TOKEN_BUDGET,
            estimatedTokens: estimateTokens(totalBytes),
            tokenEstimateExact: false,
            findings,
            gate: { failUnder: 0, passed: true },
        },
        workflow: {
            file: MIGRATION_WORKFLOW_FILE,
            manualUrl: workflowManualUrl(input.ref),
            installed: entries.some(
                (entry) =>
                    entry.path ===
                    `.github/workflows/${MIGRATION_WORKFLOW_FILE}`,
            ),
            dispatchInputs: {
                "source-path": "",
                "target-path": "",
                "base-branch": "",
            },
        },
    }
}

/** Explicit interface fixture for tests and local UI development. It is never
 * substituted for a real repository result automatically. */
export function fixtureMigrationPreview(): MigrationPreview {
    const ref = { owner: "fixture-owner", repo: "fixture-docs" }
    const entries: MigrationTreeEntry[] = [
        { path: "docs.json", type: "blob", size: 420 },
        { path: "index.mdx", type: "blob", size: 1800 },
        { path: "quickstart.mdx", type: "blob", size: 7400 },
        { path: "guides/advanced.mdx", type: "blob", size: 12800 },
        { path: "images/hero.png", type: "blob", size: 90_000 },
        {
            path: `.github/workflows/${MIGRATION_WORKFLOW_FILE}`,
            type: "blob",
            size: 2000,
        },
    ]
    return buildMigrationPreview({
        ref,
        defaultBranch: "main",
        entries,
        config: {
            name: "Fixture Docs",
            navigation: { groups: [{ group: "Start", pages: ["index"] }] },
        },
        fixture: true,
        generatedAt: "2026-01-01T00:00:00.000Z",
    })
}
