import { spawn } from "node:child_process"
import {
    appendFile,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { writeAgentContextFiles } from "../agent-context/generator.ts"
import {
    type DetectedMigrationSource,
    locateMigrationSource,
    type MigrationPlatformSelection,
} from "./detect.ts"
import {
    copyMigrationOverlay,
    listMigrationOverlayFiles,
    normalizeTargetPath,
} from "./overlay.ts"
import {
    buildMigrationCommand,
    migrationPlatformLabel,
    renderPullRequestBody,
    summarizeMigrationReport,
    validateBotBranch,
} from "./report.ts"

export type ExecResult = {
    code: number
    stdout: string
    stderr: string
}

export type ExecCommand = (input: {
    command: string
    args: string[]
    cwd: string
    env?: NodeJS.ProcessEnv
}) => Promise<ExecResult>

export type MigrationBotOptions = {
    repositoryRoot: string
    toolkitRoot: string
    sourcePath?: string
    platform?: MigrationPlatformSelection
    targetPath: string
    branch: string
    baseBranch: string
    createPr: boolean
    generateAgentContext: boolean
    env?: NodeJS.ProcessEnv
    exec?: ExecCommand
}

export type MigrationBotResult = {
    status: "pr-created" | "pr-updated" | "up-to-date" | "applied"
    sourceRoot: string
    copiedFiles: string[]
    generatedFiles: string[]
    prUrl: string | null
    prNumber: number | null
}

export class MigrationBotError extends Error {
    exitCode: number

    constructor(message: string, exitCode = 1) {
        super(message)
        this.exitCode = exitCode
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Small spawn runner: no shell, so workflow input is never evaluated as code. */
export const spawnExec: ExecCommand = ({ command, args, cwd, env }) =>
    new Promise((resolvePromise, reject) => {
        const child = spawn(command, args, {
            cwd,
            env: env ? { ...process.env, ...env } : process.env,
            stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        child.stdout.setEncoding("utf8")
        child.stderr.setEncoding("utf8")
        child.stdout.on("data", (chunk) => {
            stdout += chunk
        })
        child.stderr.on("data", (chunk) => {
            stderr += chunk
        })
        child.on("error", reject)
        child.on("close", (code) => {
            resolvePromise({ code: code ?? 1, stdout, stderr })
        })
    })

async function git(
    exec: ExecCommand,
    repositoryRoot: string,
    args: string[],
): Promise<ExecResult> {
    return exec({ command: "git", args, cwd: repositoryRoot })
}

async function ignoredOutputFiles(
    exec: ExecCommand,
    repositoryRoot: string,
    files: string[],
): Promise<string[]> {
    const ignored: string[] = []
    for (let index = 0; index < files.length; index += 100) {
        const chunk = files.slice(index, index + 100).map((file) => `./${file}`)
        const checked = await git(exec, repositoryRoot, [
            "check-ignore",
            "--",
            ...chunk,
        ])
        if (checked.code === 0)
            ignored.push(
                ...checked.stdout
                    .split("\n")
                    .filter(Boolean)
                    .map((file) =>
                        file.startsWith("./") ? file.slice(2) : file,
                    ),
            )
        else if (checked.code !== 1)
            throw new MigrationBotError(
                `Checking ignored migration output failed: ${checked.stderr.trim() || checked.stdout.trim()}`,
            )
    }
    return ignored
}

async function stageCopiedFiles(
    exec: ExecCommand,
    repositoryRoot: string,
    files: string[],
): Promise<void> {
    for (let index = 0; index < files.length; index += 100) {
        const chunk = files
            .slice(index, index + 100)
            .map((file) => `:(literal)${file}`)
        await requireSuccess(
            await git(exec, repositoryRoot, ["add", "--", ...chunk]),
            "Staging migration output",
        )
    }
}

async function requireSuccess(
    result: ExecResult,
    description: string,
): Promise<ExecResult> {
    if (result.code !== 0)
        throw new MigrationBotError(
            `${description} failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
        )
    return result
}

async function writeGithubOutput(
    env: NodeJS.ProcessEnv,
    values: Record<string, string | null>,
): Promise<void> {
    if (!env.GITHUB_OUTPUT) return
    const lines = Object.entries(values).flatMap(([key, value]) =>
        value === null ? [] : [`${key}=${value}`],
    )
    await appendFile(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8")
}

async function writeStepSummary(
    env: NodeJS.ProcessEnv,
    body: string,
): Promise<void> {
    if (!env.GITHUB_STEP_SUMMARY) return
    await appendFile(env.GITHUB_STEP_SUMMARY, `${body}\n`, "utf8")
}

function parseReportJson(body: string, path: string): unknown {
    try {
        return JSON.parse(body)
    } catch (error) {
        throw new MigrationBotError(
            `Migration report at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        )
    }
}

async function prepareBranch(input: {
    exec: ExecCommand
    repositoryRoot: string
    branch: string
    baseBranch: string
}): Promise<{ remoteBranchExisted: boolean }> {
    const { exec, repositoryRoot, branch, baseBranch } = input
    const baseRef = `refs/heads/${baseBranch}`
    await requireSuccess(
        await git(exec, repositoryRoot, [
            "fetch",
            "origin",
            `+${baseRef}:refs/remotes/origin/${baseBranch}`,
        ]),
        `Fetching origin/${baseBranch}`,
    )
    const remote = await requireSuccess(
        await git(exec, repositoryRoot, [
            "ls-remote",
            "--heads",
            "origin",
            branch,
        ]),
        `Checking remote migration branch ${branch}`,
    )
    const remoteBranchExisted = remote.stdout.trim().length > 0
    if (remoteBranchExisted)
        await requireSuccess(
            await git(exec, repositoryRoot, [
                "fetch",
                "origin",
                `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
            ]),
            `Fetching existing migration branch ${branch}`,
        )
    await requireSuccess(
        await git(exec, repositoryRoot, [
            "checkout",
            "-B",
            branch,
            `origin/${baseBranch}`,
        ]),
        `Checking out migration branch ${branch}`,
    )
    return { remoteBranchExisted }
}

type OpenPullRequest = {
    number: number
    url: string | null
    baseRefName: string | null
    headRefName: string | null
    headRepositoryOwnerLogin: string | null
}

async function repositoryOwner(
    exec: ExecCommand,
    repositoryRoot: string,
    env: NodeJS.ProcessEnv,
): Promise<string> {
    const actionsOwner = /^([^/]+)\/[^/]+$/.exec(
        env.GITHUB_REPOSITORY ?? "",
    )?.[1]
    if (actionsOwner) return actionsOwner
    const viewed = await requireSuccess(
        await exec({
            command: "gh",
            args: ["repo", "view", "--json", "owner", "--jq", ".owner.login"],
            cwd: repositoryRoot,
        }),
        "Looking up the target repository owner",
    )
    const owner = viewed.stdout.trim()
    if (!owner)
        throw new MigrationBotError(
            "gh repo view did not return the target repository owner.",
        )
    return owner
}

async function findOpenPullRequest(input: {
    exec: ExecCommand
    repositoryRoot: string
    branch: string
    baseBranch: string
    env: NodeJS.ProcessEnv
}): Promise<OpenPullRequest | null> {
    const { exec, repositoryRoot, branch, baseBranch, env } = input
    const owner = await repositoryOwner(exec, repositoryRoot, env)
    const listed = await requireSuccess(
        await exec({
            command: "gh",
            args: [
                "pr",
                "list",
                "--head",
                branch,
                "--state",
                "open",
                "--json",
                "number,url,baseRefName,headRefName,headRepositoryOwner",
                "--limit",
                "100",
            ],
            cwd: repositoryRoot,
        }),
        "Looking up existing migration pull requests",
    )
    const parsedList: unknown = JSON.parse(listed.stdout || "[]")
    if (!Array.isArray(parsedList))
        throw new MigrationBotError("gh pr list did not return a JSON array.")
    const open = parsedList.flatMap((item) => {
        if (!isRecord(item) || typeof item.number !== "number") return []
        const headRepositoryOwner = isRecord(item.headRepositoryOwner)
            ? item.headRepositoryOwner
            : null
        return [
            {
                number: item.number,
                url: typeof item.url === "string" ? item.url : null,
                baseRefName:
                    typeof item.baseRefName === "string"
                        ? item.baseRefName
                        : null,
                headRefName:
                    typeof item.headRefName === "string"
                        ? item.headRefName
                        : null,
                headRepositoryOwnerLogin:
                    headRepositoryOwner &&
                    typeof headRepositoryOwner.login === "string"
                        ? headRepositoryOwner.login
                        : null,
            },
        ]
    })
    const owned = open.filter(
        (pr) =>
            pr.headRefName === branch &&
            pr.headRepositoryOwnerLogin?.toLowerCase() === owner.toLowerCase(),
    )
    const conflicting = owned.find((pr) => pr.baseRefName !== baseBranch)
    if (conflicting)
        throw new MigrationBotError(
            `Migration branch ${branch} already has open PR #${conflicting.number} against ${conflicting.baseRefName ?? "an unknown base"}; refusing to replace it with output for ${baseBranch}. Use a different margin/* branch for this base.`,
            2,
        )
    return owned[0] ?? null
}

async function upsertPullRequest(input: {
    exec: ExecCommand
    repositoryRoot: string
    branch: string
    baseBranch: string
    title: string
    bodyPath: string
    current: OpenPullRequest | null
}): Promise<{ number: number; url: string | null; existed: boolean }> {
    const {
        exec,
        repositoryRoot,
        branch,
        baseBranch,
        title,
        bodyPath,
        current,
    } = input
    if (current) {
        await requireSuccess(
            await exec({
                command: "gh",
                args: [
                    "pr",
                    "edit",
                    String(current.number),
                    "--title",
                    title,
                    "--body-file",
                    bodyPath,
                ],
                cwd: repositoryRoot,
            }),
            `Updating migration pull request #${current.number}`,
        )
        return {
            number: current.number,
            url: current.url ?? null,
            existed: true,
        }
    }

    const created = await requireSuccess(
        await exec({
            command: "gh",
            args: [
                "pr",
                "create",
                "--head",
                branch,
                "--base",
                baseBranch,
                "--title",
                title,
                "--body-file",
                bodyPath,
            ],
            cwd: repositoryRoot,
        }),
        "Creating the migration pull request",
    )
    const url = created.stdout.trim().split(/\s+/).at(-1) ?? null
    const numberMatch = url?.match(/\/pull\/(\d+)/)
    return {
        number: numberMatch ? Number(numberMatch[1]) : 0,
        url,
        existed: false,
    }
}

/** Run detection, conversion, context generation, overlay, commit, and PR
 * upsert. Conversion remains the external pipeline's responsibility. */
export async function runMigrationBot(
    options: MigrationBotOptions,
): Promise<MigrationBotResult> {
    const exec = options.exec ?? spawnExec
    const env = options.env ?? process.env
    const repositoryRoot = resolve(options.repositoryRoot)
    const toolkitRoot = resolve(options.toolkitRoot)
    validateBotBranch(options.branch)

    const clean = await requireSuccess(
        await git(exec, repositoryRoot, ["status", "--porcelain"]),
        "Checking whether the target repository is clean",
    )
    if (clean.stdout.trim().length > 0)
        throw new MigrationBotError(
            "Target repository has uncommitted changes. The migration bot requires a clean checkout so it cannot overwrite operator work.",
        )

    let existingPr: OpenPullRequest | null = null
    let remoteBranchExisted = false
    if (options.createPr) {
        existingPr = await findOpenPullRequest({
            exec,
            repositoryRoot,
            branch: options.branch,
            baseBranch: options.baseBranch,
            env,
        })
        remoteBranchExisted = (
            await prepareBranch({
                exec,
                repositoryRoot,
                branch: options.branch,
                baseBranch: options.baseBranch,
            })
        ).remoteBranchExisted
    }

    let source: DetectedMigrationSource
    try {
        source = await locateMigrationSource({
            repositoryRoot,
            sourcePath: options.sourcePath,
            platform: options.platform,
        })
    } catch (error) {
        throw new MigrationBotError(
            error instanceof Error ? error.message : String(error),
            2,
        )
    }

    const targetPath = normalizeTargetPath(
        options.targetPath ||
            relative(repositoryRoot, source.contentRoot) ||
            ".",
    )

    const temp = await mkdtemp(join(tmpdir(), "margin-migration-"))
    const outputRoot = join(temp, "output")
    const reportPath = join(temp, "migration-report.json")
    await mkdir(outputRoot, { recursive: true })

    try {
        const migration = buildMigrationCommand({
            toolkitRoot,
            sourceRoot: source.migrationRoot,
            outputRoot,
            reportPath,
            platform: source.platform,
        })
        const converted = await exec({
            command: migration.command,
            args: migration.args,
            cwd: migration.cwd,
            env,
        })
        let reportBody: string | null = null
        try {
            reportBody = await readFile(reportPath, "utf8")
        } catch {
            reportBody = null
        }
        const report = reportBody
            ? summarizeMigrationReport(parseReportJson(reportBody, reportPath))
            : null
        if (converted.code !== 0) {
            const details = report?.errors.length
                ? `\nReported errors:\n${report.errors.slice(0, 10).join("\n")}`
                : `\nstderr:\n${converted.stderr.trim() || converted.stdout.trim()}`
            throw new MigrationBotError(
                `${migrationPlatformLabel(source.platform)} migration pipeline failed (exit ${converted.code}).${details}`,
                3,
            )
        }
        if (!report)
            throw new MigrationBotError(
                `Migration pipeline did not write a report at ${reportPath}.`,
                3,
            )
        if (report.errors.length > 0)
            throw new MigrationBotError(
                `Migration pipeline reported errors:\n${report.errors.join("\n")}`,
                3,
            )

        const generatedFiles = options.generateAgentContext
            ? await writeAgentContextFiles(outputRoot)
            : []
        const overlayFiles = await listMigrationOverlayFiles(outputRoot)
        const targetFiles = overlayFiles.map((file) =>
            targetPath ? `${targetPath}/${file}` : file,
        )
        const ignoredFiles = await ignoredOutputFiles(
            exec,
            repositoryRoot,
            targetFiles,
        )
        if (ignoredFiles.length > 0)
            throw new MigrationBotError(
                `Migration output paths are ignored by the target repository and will not be published:\n${ignoredFiles.join("\n")}\nUpdate the ignore rules, disable agent-context generation for generated paths, or exclude source files with .mintignore/.docsignore before rerunning.`,
                3,
            )
        const copiedFiles = await copyMigrationOverlay({
            outputRoot,
            repositoryRoot,
            targetPath,
        })
        const relativeSource =
            relative(repositoryRoot, source.contentRoot) || "."
        const body = renderPullRequestBody({
            sourceRoot: relativeSource,
            targetPath,
            migrationCommand: migration.display,
            report,
            copiedFiles,
            generatedFiles,
            platform: source.platform,
        })

        if (!options.createPr) {
            await writeGithubOutput(env, {
                status: "applied",
                "files-written": String(copiedFiles.length),
                "pr-url": null,
            })
            return {
                status: "applied",
                sourceRoot: source.contentRoot,
                copiedFiles,
                generatedFiles,
                prUrl: null,
                prNumber: null,
            }
        }

        await stageCopiedFiles(exec, repositoryRoot, copiedFiles)
        const cached = await git(exec, repositoryRoot, [
            "diff",
            "--cached",
            "--quiet",
        ])
        if (cached.code === 0) {
            if (remoteBranchExisted)
                await requireSuccess(
                    await git(exec, repositoryRoot, [
                        "push",
                        "--force-with-lease",
                        "origin",
                        `HEAD:refs/heads/${options.branch}`,
                    ]),
                    `Resetting migration branch ${options.branch} to the up-to-date base`,
                )
            await writeGithubOutput(env, {
                status: "up-to-date",
                "files-written": "0",
                "pr-url": existingPr?.url ?? null,
                "pr-number": existingPr ? String(existingPr.number) : null,
            })
            await writeStepSummary(
                env,
                "## Migration\n\nThe migration output is unchanged; the bot branch was synchronized with the base branch.",
            )
            return {
                status: "up-to-date",
                sourceRoot: source.contentRoot,
                copiedFiles: [],
                generatedFiles,
                prUrl: existingPr?.url ?? null,
                prNumber: existingPr?.number ?? null,
            }
        }
        if (cached.code !== 1)
            throw new MigrationBotError(
                `Checking staged migration changes failed: ${cached.stderr.trim()}`,
            )

        await requireSuccess(
            await git(exec, repositoryRoot, [
                "-c",
                "user.name=github-actions[bot]",
                "-c",
                "user.email=41898282+github-actions[bot]@users.noreply.github.com",
                "commit",
                "-m",
                `docs: migrate ${migrationPlatformLabel(source.platform)} documentation to Margin`,
            ]),
            "Committing migration output",
        )
        const pushArgs = remoteBranchExisted
            ? ["push", "--force-with-lease", "origin", options.branch]
            : ["push", "-u", "origin", options.branch]
        await requireSuccess(
            await git(exec, repositoryRoot, pushArgs),
            `Pushing migration branch ${options.branch}`,
        )

        const title = `Migrate ${migrationPlatformLabel(source.platform)} documentation to Margin`
        const bodyPath = join(temp, "pull-request-body.md")
        await writeFile(bodyPath, body, "utf8")
        const pr = await upsertPullRequest({
            exec,
            repositoryRoot,
            branch: options.branch,
            baseBranch: options.baseBranch,
            title,
            bodyPath,
            current: existingPr,
        })
        await writeGithubOutput(env, {
            status: pr.existed ? "pr-updated" : "pr-created",
            "files-written": String(copiedFiles.length),
            "pr-url": pr.url,
            "pr-number": pr.number ? String(pr.number) : null,
        })
        await writeStepSummary(env, body)
        return {
            status: pr.existed ? "pr-updated" : "pr-created",
            sourceRoot: source.contentRoot,
            copiedFiles,
            generatedFiles,
            prUrl: pr.url,
            prNumber: pr.number || null,
        }
    } finally {
        await rm(temp, { recursive: true, force: true })
    }
}
