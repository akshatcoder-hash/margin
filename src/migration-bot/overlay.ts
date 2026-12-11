import { copyFile, mkdir, readdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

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
    const targetRoot = resolve(input.repositoryRoot, targetRelative)
    const copied: string[] = []

    async function walk(directory: string, prefix: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
            assertSafeOverlayPath(relativePath)
            const full = join(directory, entry.name)
            if (entry.isDirectory()) {
                await walk(full, relativePath)
                continue
            }
            if (!entry.isFile())
                throw new Error(
                    `Migration output contains a non-regular file: ${relativePath}`,
                )
            const destination = join(targetRoot, relativePath)
            await mkdir(dirname(destination), { recursive: true })
            await copyFile(full, destination)
            copied.push(
                targetRelative
                    ? `${targetRelative}/${relativePath}`
                    : relativePath,
            )
        }
    }

    await mkdir(targetRoot, { recursive: true })
    await walk(outputRoot, "")
    return copied.sort((a, b) => a.localeCompare(b))
}
