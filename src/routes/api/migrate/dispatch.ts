import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"
import { env } from "@/env"
import { dispatchAuth, GitHubApiError, githubApi } from "@/lib/migrate-github"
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
})
const repoResponseSchema = z.object({
    default_branch: z.string().min(1),
})

function setupRequired(ref: { owner: string; repo: string }, reason: string) {
    return {
        error: "setup_required",
        reason,
        manualUrl: workflowManualUrl(ref),
        installUrl: env.MIGRATION_GITHUB_APP_INSTALL_URL ?? null,
        setup: [
            `Install .github/workflows/${MIGRATION_WORKFLOW_FILE} in the target repository; the migration bot lane owns that workflow.`,
            "Configure either MIGRATION_GITHUB_TOKEN with Actions write access for a testing deployment, or MIGRATION_GITHUB_APP_ID and MIGRATION_GITHUB_APP_PRIVATE_KEY for production.",
            "Install that GitHub App on each target repository with Actions: write and Metadata: read permissions; runtime workflow permissions are contents: write, pull-requests: write, and issues: write.",
        ],
    }
}

export const Route = createFileRoute("/api/migrate/dispatch")({
    server: {
        handlers: {
            POST: async ({ request }) => {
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

                let auth: Awaited<ReturnType<typeof dispatchAuth>>
                try {
                    auth = await dispatchAuth(ref)
                } catch (error) {
                    if (error instanceof GitHubApiError && error.status === 404)
                        return json(
                            setupRequired(ref, "app_not_installed"),
                            409,
                        )
                    throw error
                }
                if ("error" in auth) {
                    return json(
                        setupRequired(
                            ref,
                            auth.error === "app_not_installed"
                                ? "app_not_installed"
                                : "missing_credentials",
                        ),
                        auth.error === "app_not_installed" ? 409 : 503,
                    )
                }

                let baseBranch = parsedBody.data.baseBranch
                if (!baseBranch) {
                    const repoData = await githubApi({
                        path: `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`,
                        token: auth.token,
                    })
                    const repoParsed = repoResponseSchema.safeParse(repoData)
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

                try {
                    await githubApi({
                        path: `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/actions/workflows/${MIGRATION_WORKFLOW_FILE}/dispatches`,
                        token: auth.token,
                        method: "POST",
                        body: {
                            ref: baseBranch,
                            inputs: {
                                "source-path": parsedBody.data.sourcePath,
                                "target-path": parsedBody.data.targetPath,
                                "base-branch": parsedBody.data.baseBranch,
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
                                ...setupRequired(ref, "workflow_missing"),
                                message:
                                    "The target repository does not have .github/workflows/mintlify-migration.yml on the selected ref yet.",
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
                                    "The configured GitHub credential cannot dispatch Actions in the target repository. Use a GitHub App installed there with Actions: write.",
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
