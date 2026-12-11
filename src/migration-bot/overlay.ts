import { copyFile, lstat, mkdir, readdir, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { errorCode } from "../lib/error-code.ts"

const FORBIDDEN_OVERLAY_PATH =
    /(^|\/)\.git(?:\/|$)|(^|\/)node_modules(?:\/|$)|(^|\/)\.env(?:\.|$)/

/** Validate one output-tree relative path before it is overlaid on a repo. */
export function assertSafeOverlayPath(path: string): void {
    const normalized = path.split(/[\\/]+/).join("/")
    if (
        path.length === 0 ||
        path.startsWith("/") ||
        /^[a-z]:/i.test(path) ||
        normalized.split("/").includes("..") ||
        FORBIDDEN_OVERLAY_PATH.test(normalized)
    )
        throw new Error(`Migration output path is not safe to apply: ${path}`)
}

/** Validate and normalize the repository-relative directory receiving the
 * migration overlay. The empty string and "." mean the repository root. */
export function normalizeTargetPath(targetPath: string): string {
    if (targetPath.startsWith("/") || /^[a-z]:/i.test(targetPath))
        throw new Error(
            `Target path is not inside the repository: ${targetPath}`,
        )
    const segments = (targetPath || ".")
        .split(/[\\/]+/)
        .filter((segment) => segment.length > 0 && segment !== ".")
    if (segments.includes(".."))
        throw new Error(
            `Target path is not inside the repository: ${targetPath}`,
        )
    const normalized = segments.join("/")
    if (FORBIDDEN_OVERLAY_PATH.test(normalized))
        throw new Error(
            `Target path is not inside the repository: ${targetPath}`,
        )
    return normalized
}

function escapesRoot(root: string, path: string): boolean {
    const inside = relative(root, path)
    return inside === ".." || inside.startsWith("../") || isAbsolute(inside)
}

async function ensureRepositoryDirectory(input: {
    repositoryRoot: string
    realRepositoryRoot: string
    directory: string
}): Promise<void> {
    const { repositoryRoot, realRepositoryRoot, directory } = input
    if (escapesRoot(repositoryRoot, directory))
        throw new Error(
            `Migration output directory escapes the repository: ${directory}`,
        )
    const parts = relative(repositoryRoot, directory)
        .split(/[\\/]+/)
        .filter(Boolean)
    let current = repositoryRoot
    for (const part of parts) {
        const next = join(current, part)
        try {
            const info = await lstat(next)
            if (info.isSymbolicLink())
                throw new Error(
                    `Migration output destination contains a symbolic link: ${next}`,
                )
            if (!info.isDirectory())
                throw new Error(
                    `Migration output destination is not a directory: ${next}`,
                )
        } catch (error) {
            if (errorCode(error) !== "ENOENT") throw error
            const realParent = await realpath(current)
            if (escapesRoot(realRepositoryRoot, realParent))
                throw new Error(
                    `Migration output directory escapes the repository: ${next}`,
                )
            await mkdir(next)
        }
        const realNext = await realpath(next)
        if (escapesRoot(realRepositoryRoot, realNext))
            throw new Error(
                `Migration output directory escapes the repository: ${next}`,
            )
        current = next
    }
}

/** List validated files emitted by the converter, relative to its output
 * root, without writing anything into the target repository. */
export async function listMigrationOverlayFiles(
    outputRootInput: string,
): Promise<string[]> {
    const outputRoot = resolve(outputRootInput)
    const files: string[] = []

    async function walk(directory: string, prefix: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
            assertSafeOverlayPath(relativePath)
            if (entry.isDirectory()) {
                await walk(join(directory, entry.name), relativePath)
                continue
            }
            if (!entry.isFile())
                throw new Error(
                    `Migration output contains a non-regular file: ${relativePath}`,
                )
            files.push(relativePath)
        }
    }

    await walk(outputRoot, "")
    return files.sort((a, b) => a.localeCompare(b))
}

/**
 * Copy the conversion output as a non-destructive overlay. Existing files are
 * overwritten only when the converter emitted the same path; files absent from
 * the output are left untouched, so source content is never deleted here.
 */
export async function copyMigrationOverlay(input: {
    outputRoot: string
    repositoryRoot: string
    targetPath?: string
}): Promise<string[]> {
    const outputRoot = resolve(input.outputRoot)
    const targetRelative = normalizeTargetPath(input.targetPath ?? ".")
    const repositoryRoot = resolve(input.repositoryRoot)
    const realRepositoryRoot = await realpath(repositoryRoot)
    const targetRoot = resolve(repositoryRoot, targetRelative)
    const copied: string[] = []

    await ensureRepositoryDirectory({
        repositoryRoot,
        realRepositoryRoot,
        directory: targetRoot,
    })
    for (const relativePath of await listMigrationOverlayFiles(outputRoot)) {
        const source = join(outputRoot, relativePath)
        const destination = join(targetRoot, relativePath)
        await ensureRepositoryDirectory({
            repositoryRoot,
            realRepositoryRoot,
            directory: dirname(destination),
        })
        try {
            const existing = await lstat(destination)
            if (!existing.isFile())
                throw new Error(
                    `Migration output destination is not a regular file: ${relativePath}`,
                )
        } catch (error) {
            if (errorCode(error) !== "ENOENT") throw error
        }
        await copyFile(source, destination)
        copied.push(
            targetRelative ? `${targetRelative}/${relativePath}` : relativePath,
        )
    }
    return copied.sort((a, b) => a.localeCompare(b))
}
