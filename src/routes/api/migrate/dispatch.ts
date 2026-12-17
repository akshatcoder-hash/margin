import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"
import { GitHubApiError, githubApi } from "@/lib/migrate-github"
import {
    migrationOAuthConfigured,
    readMigrationSession,
} from "@/lib/migrate-oauth"
import {
    MIGRATION_WORKFLOW_FILE,
    parseGitHubRepoInput,
    workflowActionsUrl,
    workflowManualUrl,
} from "@/lib/migrate-one-click"

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body, null, 2), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
        },
    })
}

const dispatchBodySchema = z.object({
    repo: z.string().min(1),
    sourcePath: z.string().default(""),
    targetPath: z.string().default(""),
    baseBranch: z.string().default(""),
    platform: z.enum(["mintlify", "gitbook"]).optional(),
})
const repoResponseSchema = z.object({
    default_branch: z.string().min(1),
})

function setupRequired(ref: { owner: string; repo: string }) {
    return {
        error: "setup_required",
        reason: "oauth_not_configured",
        manualUrl: workflowManualUrl(ref),
        setup: [
            "Create a GitHub OAuth app for the Margin deployment and configure its authorization callback URL as <margin-origin>/api/migrate/auth/callback.",
            "Set MIGRATION_GITHUB_OAUTH_CLIENT_ID and MIGRATION_GITHUB_OAUTH_CLIENT_SECRET on the Margin deployment.",
            `Install .github/workflows/${MIGRATION_WORKFLOW_FILE} in the target repository; the migration bot lane owns that workflow.`,
        ],
    }
}

export const Route = createFileRoute("/api/migrate/dispatch")({
    server: {
        handlers: {
            POST: async ({ request }) => {
                const fetchSite = request.headers.get("sec-fetch-site")
                if (fetchSite !== null && fetchSite !== "same-origin")
                    return json(
                        {
                            error: "forbidden",
                            message: "Cross-site dispatch is forbidden.",
                        },
                        403,
                    )

                let body: unknown = null
                try {
                    body = await request.json()
                } catch {
                    body = null
                }
                const parsedBody = dispatchBodySchema.safeParse(body)
                if (!parsedBody.success)
                    return json(
                        {
                            error: "invalid_body",
                            message:
                                "POST JSON with repo plus optional sourcePath, targetPath, and baseBranch.",
                        },
                        400,
                    )
                const ref = parseGitHubRepoInput(parsedBody.data.repo)
                if (!ref)
                    return json(
                        {
                            error: "invalid_repo",
                            message:
                                "Enter a GitHub repository as owner/repo or a github.com repository URL.",
                        },
                        400,
                    )

                if (!migrationOAuthConfigured())
                    return json(setupRequired(ref), 503)

                const session = readMigrationSession(request)
                if (!session) {
                    return json(
                        {
                            error: "github_auth_required",
                            message:
                                "Connect GitHub with an account that can dispatch Actions in the target repository.",
                            connectUrl: `/api/migrate/auth/login?repo=${encodeURIComponent(`${ref.owner}/${ref.repo}`)}`,
                            manualUrl: workflowManualUrl(ref),
                        },
                        401,
                    )
                }

                let baseBranch = parsedBody.data.baseBranch
                try {
                    if (!baseBranch) {
                        const repoData = await githubApi({
                            path: `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`,
                            token: session.token,
                        })
                        const repoParsed =
                            repoResponseSchema.safeParse(repoData)
                        if (!repoParsed.success)
                            return json(
                                {
                                    error: "github_repo_invalid",
                                    message:
                                        "GitHub returned an unexpected repository response.",
                                },
                                502,
                            )
                        baseBranch = repoParsed.data.default_branch
                    }

                    await githubApi({
                        path: `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/actions/workflows/${MIGRATION_WORKFLOW_FILE}/dispatches`,
                        token: session.token,
                        method: "POST",
                        body: {
                            ref: baseBranch,
                            inputs: {
                                "source-path": parsedBody.data.sourcePath,
                                "target-path": parsedBody.data.targetPath,
                                "base-branch": parsedBody.data.baseBranch,
                                ...(parsedBody.data.platform
                                    ? { platform: parsedBody.data.platform }
                                    : {}),
                            },
                        },
                    })
                } catch (error) {
                    if (
                        error instanceof GitHubApiError &&
                        error.status === 404
                    ) {
                        return json(
                            {
                                error: "workflow_missing",
                                message:
                                    "The target repository does not have .github/workflows/mintlify-migration.yml on the selected ref yet, or the connected GitHub account cannot see it.",
                                manualUrl: workflowManualUrl(ref),
                            },
                            409,
                        )
                    }
                    if (
                        error instanceof GitHubApiError &&
                        error.status === 403
                    ) {
                        return json(
                            {
                                error: "dispatch_forbidden",
                                message:
                                    "The connected GitHub account cannot dispatch Actions in the target repository. Sign in with an account that has write access there.",
                                manualUrl: workflowManualUrl(ref),
                            },
                            403,
                        )
                    }
                    throw error
                }

                return json(
                    {
                        ok: true,
                        status: "dispatched",
                        ref: baseBranch,
                        actionsUrl: workflowActionsUrl(ref),
                        manualUrl: workflowManualUrl(ref),
                        message:
                            "Migration workflow dispatched. The run creates or updates the margin/mintlify-migration branch and its pull request.",
                    },
                    202,
                )
            },
        },
    },
})
