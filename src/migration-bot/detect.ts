import { readdir, readFile, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { errorCode } from "../lib/error-code.ts"

export type MintlifySource = {
    platform: "mintlify"
    root: string
    configFile: "docs.json" | "mint.json"
    configPath: string
    config: Record<string, unknown>
    pageCount: number
    reasons: string[]
    warnings: string[]
}

export type DocusaurusSource = {
    platform: "docusaurus"
    root: string
    configFile: string
    configPath: string
    pageCount: number
    reasons: string[]
    warnings: string[]
}

export type MigrationSource = MintlifySource | DocusaurusSource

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
        platform: "mintlify",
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

const DOCUSAURUS_CONFIG_FILES = [
    "docusaurus.config.js",
    "docusaurus.config.mjs",
    "docusaurus.config.ts",
    "docusaurus.config.cjs",
] as const

/** Inspect one candidate Docusaurus site root. Detection is deliberately
 * shallow: conversion performs the authoritative config/static analysis. */
export async function inspectDocusaurusSource(
    root: string,
): Promise<DocusaurusSource | null> {
    const absoluteRoot = resolve(root)
    let configFile: string | null = null
    for (const file of DOCUSAURUS_CONFIG_FILES) {
        if (await fileExists(join(absoluteRoot, file))) {
            configFile = file
            break
        }
    }
    if (!configFile) return null

    const docsRoot = join(absoluteRoot, "docs")
    const docsInfo = await stat(docsRoot).catch(() => null)
    const pageCount = docsInfo?.isDirectory()
        ? await countDocumentationPages(docsRoot)
        : 0
    const warnings: string[] = []
    if (pageCount === 0)
        warnings.push(
            "No Markdown or MDX pages were found under docs/; the migration pipeline will decide whether a custom docs path is valid.",
        )
    return {
        platform: "docusaurus",
        root: absoluteRoot,
        configFile,
        configPath: join(absoluteRoot, configFile),
        pageCount,
        reasons: [
            `${configFile} is present`,
            ...(pageCount > 0
                ? [
                      `${pageCount} Markdown/MDX page${pageCount === 1 ? "" : "s"} found under docs/`,
                  ]
                : []),
        ],
        warnings,
    }
}

async function candidateDirectories(repositoryRoot: string): Promise<string[]> {
    return [repositoryRoot, ...(await firstLevelDirectories(repositoryRoot))]
}

/**
 * Locate either supported documentation source. Explicit paths fail when no
 * platform recognizes them; implicit detection requires exactly one match so
 * the bot never guesses between platforms or first-level sites.
 */
export async function locateMigrationSource(input: {
    repositoryRoot: string
    sourcePath?: string
}): Promise<MigrationSource> {
    const repositoryRoot = resolve(input.repositoryRoot)
    if (input.sourcePath) {
        const explicit = resolve(repositoryRoot, input.sourcePath)
        const inside = relative(repositoryRoot, explicit)
        if (inside === ".." || inside.startsWith("../") || isAbsolute(inside))
            throw new Error(
                `Source path must stay inside the target repository: ${input.sourcePath}`,
            )
        const [mintlify, docusaurus] = await Promise.all([
            inspectMintlifySource(explicit),
            inspectDocusaurusSource(explicit),
        ])
        const matches = [mintlify, docusaurus].filter(
            (source): source is MigrationSource => source !== null,
        )
        if (matches.length === 1) return matches[0]
        if (matches.length > 1)
            throw new Error(
                `Both Mintlify and Docusaurus configuration were found at ${explicit}. Pass an explicit source path containing only one documentation platform.`,
            )
        throw new Error(
            `No supported documentation configuration (docs.json, mint.json, or docusaurus.config.*) found at ${explicit}.`,
        )
    }

    const matches: MigrationSource[] = []
    for (const candidate of await candidateDirectories(repositoryRoot)) {
        const [mintlify, docusaurus] = await Promise.all([
            inspectMintlifySource(candidate),
            inspectDocusaurusSource(candidate),
        ])
        if (mintlify) matches.push(mintlify)
        if (docusaurus) matches.push(docusaurus)
    }
    if (matches.length === 1) return matches[0]
    if (matches.length === 0)
        throw new Error(
            `No supported documentation configuration (docs.json, mint.json, or docusaurus.config.*) found in ${repositoryRoot} or its first-level documentation directories.`,
        )
    throw new Error(
        `Multiple possible documentation roots found: ${matches
            .map((match) => match.root)
            .join(", ")}. Pass --source explicitly.`,
    )
}
