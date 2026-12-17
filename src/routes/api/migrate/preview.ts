import { Buffer } from "node:buffer"
import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"
import { env } from "@/env"
import { GitHubApiError, githubApi } from "@/lib/migrate-github"
import {
    migrationOAuthConfigured,
    readMigrationSession,
} from "@/lib/migrate-oauth"
import {
    buildMigrationPreview,
    fixtureMigrationPreview,
    parseGitHubRepoInput,
    treeEntrySchema,
} from "@/lib/migrate-one-click"
import { readStaticExportedObject } from "@/migrate/static-js-object"

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body, null, 2), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
        },
    })
}

function authHint(ref: { owner: string; repo: string }, token?: string) {
    if (token || !migrationOAuthConfigured()) return {}
    return {
        connectUrl: `/api/migrate/auth/login?repo=${encodeURIComponent(`${ref.owner}/${ref.repo}`)}`,
    }
}

const repoResponseSchema = z.object({
    default_branch: z.string().min(1),
})
const treeResponseSchema = z.object({
    tree: z.array(treeEntrySchema),
    truncated: z.boolean().optional(),
})
const contentResponseSchema = z.object({
    content: z.string(),
    encoding: z.string(),
})

async function fetchConfig(input: {
    owner: string
    repo: string
    branch: string
    entries: z.infer<typeof treeEntrySchema>[]
    token?: string
}): Promise<unknown> {
    const config = input.entries.find(
        (entry) =>
            entry.path === "docs.json" ||
            entry.path === "mint.json" ||
            /^[^/]+\/(docs|mint)\.json$/.test(entry.path) ||
            /^([^/]+\/)?docusaurus\.config\.(js|mjs|ts|cjs)$/.test(entry.path),
    )
    if (!config) return null
    const data = await githubApi({
        path: `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${config.path
            .split("/")
            .map(encodeURIComponent)
            .join("/")}?ref=${encodeURIComponent(input.branch)}`,
        token: input.token,
    })
    const parsed = contentResponseSchema.safeParse(data)
    if (!parsed.success || parsed.data.encoding !== "base64") return null
    try {
        const text = Buffer.from(parsed.data.content, "base64").toString("utf8")
        if (/docusaurus\.config\.(js|mjs|ts|cjs)$/.test(config.path))
            return readStaticExportedObject(text, ["config"])
        return JSON.parse(text)
    } catch {
        return null
    }
}

export const Route = createFileRoute("/api/migrate/preview")({
    server: {
        handlers: {
            GET: async ({ request }) => {
                const url = new URL(request.url)
                const input = url.searchParams.get("repo") ?? ""
                if (input.trim() === "fixture")
                    return json(fixtureMigrationPreview())
                const ref = parseGitHubRepoInput(input)
                if (!ref) {
                    return json(
                        {
                            error: "invalid_repo",
                            message:
                                "Enter a GitHub repository as owner/repo or a github.com repository URL.",
                        },
                        400,
                    )
                }
                if (env.MIGRATION_PREVIEW_FIXTURE === "1")
                    return json(fixtureMigrationPreview())

                const token = readMigrationSession(request)?.token
                try {
                    const repoData = await githubApi({
                        path: `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`,
                        token,
                    })
                    const repoParsed = repoResponseSchema.safeParse(repoData)
                    if (!repoParsed.success)
                        throw new Error(
                            "GitHub repository response was invalid",
                        )
                    const defaultBranch = repoParsed.data.default_branch
                    const treeData = await githubApi({
                        path: `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`,
                        token,
                    })
                    const treeParsed = treeResponseSchema.safeParse(treeData)
                    if (!treeParsed.success)
                        throw new Error("GitHub tree response was invalid")
                    const config = await fetchConfig({
                        owner: ref.owner,
                        repo: ref.repo,
                        branch: defaultBranch,
                        entries: treeParsed.data.tree,
                        token,
                    })
                    return json(
                        buildMigrationPreview({
                            ref,
                            defaultBranch,
                            entries: treeParsed.data.tree,
                            config,
                            truncated: treeParsed.data.truncated === true,
                        }),
                    )
                } catch (error) {
                    if (error instanceof GitHubApiError) {
                        if (error.status === 404) {
                            return json(
                                {
                                    error: "repo_not_found",
                                    message:
                                        "GitHub could not see that repository. Check the owner/repo spelling, or connect GitHub for a private repository you can access.",
                                    ...authHint(ref, token),
                                },
                                404,
                            )
                        }
                        if (error.status === 403) {
                            return json(
                                {
                                    error: "github_rate_limited",
                                    message:
                                        "GitHub API access is rate-limited or forbidden. Connect GitHub or try again later.",
                                    ...authHint(ref, token),
                                },
                                502,
                            )
                        }
                    }
                    return json(
                        {
                            error: "preview_failed",
                            message:
                                "The repository preview could not be completed. The migration workflow can still be run manually from GitHub Actions.",
                        },
                        502,
                    )
                }
            },
        },
    },
})
