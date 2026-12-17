import { readdir, readFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { errorCode } from "../lib/error-code.ts"
import { type GitBookSource, inspectGitBookSource } from "../migrate/gitbook.ts"

export type MintlifySource = {
    root: string
    configFile: "docs.json" | "mint.json"
    configPath: string
    config: Record<string, unknown>
    pageCount: number
    reasons: string[]
    warnings: string[]
}

const CONFIG_FILES = ["docs.json", "mint.json"] as const
const MINTLIFY_KEYS = [
    "anchors",
    "api",
    "appearance",
    "background",
    "colors",
    "favicon",
    "integrations",
    "logo",
    "navigation",
    "openapi",
    "redirects",
    "styling",
    "tabs",
    "theme",
]

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function fileExists(path: string): Promise<boolean> {
    try {
        await readFile(path, { flag: "r" })
        return true
    } catch (error) {
        if (errorCode(error) === "ENOENT") return false
        throw error
    }
}

async function readJsonObject(path: string): Promise<Record<string, unknown>> {
    let parsed: unknown
    try {
        parsed = JSON.parse(await readFile(path, "utf8"))
    } catch (error) {
        throw new Error(
            `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        )
    }
    if (!isRecord(parsed))
        throw new Error(`${path} must contain a JSON object.`)
    return parsed
}

async function countDocumentationPages(root: string): Promise<number> {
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
            if (entry.isFile() && /\.mdx?$/i.test(entry.name)) count += 1
        }
    }
    return count
}

/** Inspect one candidate docs root. A root without docs.json/mint.json is not
 * a Mintlify source; a root with either file is accepted even when the tree is
 * small so the migration pipeline can produce the authoritative validation. */
export async function inspectMintlifySource(
    root: string,
): Promise<MintlifySource | null> {
    const absoluteRoot = resolve(root)
    const present = []
    for (const file of CONFIG_FILES) {
        if (await fileExists(join(absoluteRoot, file))) present.push(file)
    }
    if (present.length === 0) return null

    const configFile = present.includes("docs.json") ? "docs.json" : "mint.json"
    const configPath = join(absoluteRoot, configFile)
    const config = await readJsonObject(configPath)
    const keys = MINTLIFY_KEYS.filter((key) => key in config)
    const pageCount = await countDocumentationPages(absoluteRoot)
    const warnings: string[] = []
    if (present.includes("mint.json") && present.includes("docs.json"))
        warnings.push(
            "Both docs.json and mint.json are present; docs.json takes precedence and mint.json is legacy input.",
        )
    if (pageCount === 0)
        warnings.push(
            "No Markdown or MDX pages were found; the migration pipeline will decide whether the source is valid.",
        )

    return {
        root: absoluteRoot,
        configFile,
        configPath,
        config,
        pageCount,
        reasons: [
            `${configFile} is present`,
            ...(keys.length > 0
                ? [`Mintlify-compatible keys: ${keys.join(", ")}`]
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

async function firstLevelDirectories(root: string): Promise<string[]> {
    const entries = await readdir(root, { withFileTypes: true })
    return entries
        .filter(
            (entry) =>
                entry.isDirectory() &&
                entry.name !== "node_modules" &&
                !entry.name.startsWith("."),
        )
        .map((entry) => join(root, entry.name))
}

/**
 * Locate a Mintlify docs root without walking dependency or hidden trees. The
 * repository root wins when it is a source; otherwise exactly one first-level
 * candidate may match. Ambiguity is an operator error, not a guess.
 */
export async function locateMintlifySource(input: {
    repositoryRoot: string
    sourcePath?: string
}): Promise<MintlifySource> {
    const repositoryRoot = resolve(input.repositoryRoot)
    if (input.sourcePath) {
        const explicit = resolve(repositoryRoot, input.sourcePath)
        const inside = relative(repositoryRoot, explicit)
        if (inside === ".." || inside.startsWith("../") || isAbsolute(inside))
            throw new Error(
                `Source path must stay inside the target repository: ${input.sourcePath}`,
            )
        const source = await inspectMintlifySource(explicit)
        if (!source)
            throw new Error(
                `No Mintlify configuration (docs.json or mint.json) found at ${explicit}.`,
            )
        return source
    }

    const candidates = [
        repositoryRoot,
        ...(await firstLevelDirectories(repositoryRoot)),
    ]
    const matches = []
    for (const candidate of candidates) {
        const source = await inspectMintlifySource(candidate)
        if (source) matches.push(source)
    }
    if (matches.length === 1) return matches[0]
    if (matches.length === 0)
        throw new Error(
            `No Mintlify configuration (docs.json or mint.json) found in ${repositoryRoot} or its first-level documentation directories.`,
        )
    throw new Error(
        `Multiple possible Mintlify documentation roots found: ${matches
            .map((match) => match.root)
            .join(", ")}. Pass --source explicitly.`,
    )
}

export type MigrationPlatform = "mintlify" | "gitbook"
export type MigrationPlatformSelection = MigrationPlatform | "auto"

export type DetectedMigrationSource =
    | (MintlifySource & {
          platform: "mintlify"
          migrationRoot: string
          contentRoot: string
      })
    | {
          platform: "gitbook"
          root: string
          migrationRoot: string
          contentRoot: string
          configFile: string
          configPath: string | null
          pageCount: number
          reasons: string[]
          warnings: string[]
      }

function detectedMintlify(source: MintlifySource): DetectedMigrationSource {
    return {
        platform: "mintlify",
        migrationRoot: source.root,
        contentRoot: source.root,
        ...source,
    }
}

function detectedGitBook(source: GitBookSource): DetectedMigrationSource {
    return {
        platform: "gitbook",
        root: source.contentRoot,
        migrationRoot: source.root,
        contentRoot: source.contentRoot,
        configFile: source.configFile,
        configPath: source.configPath,
        pageCount: source.pageCount,
        reasons: source.reasons,
        warnings: source.warnings,
    }
}

/** Inspect one candidate root for either supported migration source. A
 * docs.json/mint.json wins when both systems are present because that file is
 * already Margin-compatible input; otherwise GitBook markers are considered. */
export async function inspectMigrationSource(
    root: string,
): Promise<DetectedMigrationSource | null> {
    const mintlify = await inspectMintlifySource(root)
    if (mintlify) return detectedMintlify(mintlify)
    const gitbook = await inspectGitBookSource(root)
    return gitbook ? detectedGitBook(gitbook) : null
}

function platformLabel(platform: MigrationPlatformSelection): string {
    return platform === "auto" ? "Mintlify or GitBook" : platform
}

/**
 * Locate a supported docs root without walking dependency or hidden trees.
 * The repository root wins when it is a source; otherwise exactly one
 * first-level candidate may match. Ambiguity is an operator error, not a guess.
 */
export async function locateMigrationSource(input: {
    repositoryRoot: string
    sourcePath?: string
    platform?: MigrationPlatformSelection
}): Promise<DetectedMigrationSource> {
    const platform = input.platform ?? "auto"
    const repositoryRoot = resolve(input.repositoryRoot)
    const inspect = async (candidate: string) => {
        if (platform === "mintlify") {
            const mintlify = await inspectMintlifySource(candidate)
            return mintlify ? detectedMintlify(mintlify) : null
        }
        if (platform === "gitbook") {
            const gitbook = await inspectGitBookSource(candidate)
            return gitbook ? detectedGitBook(gitbook) : null
        }
        return inspectMigrationSource(candidate)
    }

    if (input.sourcePath) {
        const explicit = resolve(repositoryRoot, input.sourcePath)
        const inside = relative(repositoryRoot, explicit)
        if (inside === ".." || inside.startsWith("../") || isAbsolute(inside))
            throw new Error(
                `Source path must stay inside the target repository: ${input.sourcePath}`,
            )
        const source = await inspect(explicit)
        if (!source)
            throw new Error(
                `No ${platformLabel(platform)} documentation source found at ${explicit}.`,
            )
        return source
    }

    const rootSource = await inspect(repositoryRoot)
    if (rootSource) return rootSource

    const matches: DetectedMigrationSource[] = []
    for (const candidate of await firstLevelDirectories(repositoryRoot)) {
        const source = await inspect(candidate)
        if (source) matches.push(source)
    }
    if (matches.length === 1) return matches[0]
    if (matches.length === 0)
        throw new Error(
            `No ${platformLabel(platform)} documentation source found in ${repositoryRoot} or its first-level documentation directories.`,
        )
    throw new Error(
        `Multiple possible documentation roots found: ${matches
            .map((match) => match.migrationRoot)
            .join(", ")}. Pass --source explicitly.`,
    )
}
