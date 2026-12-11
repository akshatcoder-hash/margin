import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"
import { env } from "@/env"
import { siteUrlFromRequest } from "@/lib/base-path"
import { githubApi } from "@/lib/migrate-github"
import {
    clearMigrationCookie,
    MIGRATION_OAUTH_SESSION_SECONDS,
    MIGRATION_OAUTH_STATE_COOKIE,
    migrationOAuthConfigured,
    migrationSessionCookie,
    readOAuthState,
} from "@/lib/migrate-oauth"
import { parseGitHubRepoInput } from "@/lib/migrate-one-click"

const tokenResponseSchema = z.object({
    access_token: z.string().min(1).optional(),
    error: z.string().optional(),
})
const userResponseSchema = z.object({
    login: z.string().min(1).optional(),
})

function migrateRedirect(request: Request, repoInput: string): string {
    const ref = parseGitHubRepoInput(repoInput)
    const query = ref
        ? `?repo=${encodeURIComponent(`${ref.owner}/${ref.repo}`)}`
        : ""
    return `${siteUrlFromRequest(request)}/migrate${query}`
}

export const Route = createFileRoute("/api/migrate/auth/callback")({
    server: {
        handlers: {
            GET: async ({ request }) => {
                const state = readOAuthState(request)
                const url = new URL(request.url)
                const code = url.searchParams.get("code")
                const suppliedState = url.searchParams.get("state")
                if (!state || !code || suppliedState !== state.nonce)
                    return new Response("Invalid OAuth state", { status: 403 })

                const clientId = env.MIGRATION_GITHUB_OAUTH_CLIENT_ID
                const clientSecret = env.MIGRATION_GITHUB_OAUTH_CLIENT_SECRET
                if (!migrationOAuthConfigured() || !clientId || !clientSecret)
                    return new Response("OAuth is not configured", {
                        status: 503,
                    })

                const redirectUri = `${siteUrlFromRequest(request)}/api/migrate/auth/callback`
                const tokenResponse = await fetch(
                    "https://github.com/login/oauth/access_token",
                    {
                        method: "POST",
                        headers: {
                            Accept: "application/json",
                            "Content-Type": "application/json",
                            "User-Agent": "margin-migrate-one-click",
                        },
                        body: JSON.stringify({
                            client_id: clientId,
                            client_secret: clientSecret,
                            code,
                            redirect_uri: redirectUri,
                        }),
                    },
                )
                const tokenData = tokenResponseSchema.safeParse(
                    await tokenResponse.json(),
                )
                if (
                    !tokenResponse.ok ||
                    !tokenData.success ||
                    !tokenData.data.access_token
                )
                    return new Response("GitHub authorization failed", {
                        status: 502,
                    })

                const token = tokenData.data.access_token
                let login: string | undefined
                try {
                    const userData = await githubApi({ path: "/user", token })
                    const user = userResponseSchema.safeParse(userData)
                    if (user.success) login = user.data.login
                } catch {
                    login = undefined
                }

                const sessionCookie = migrationSessionCookie(request, {
                    token,
                    login,
                    expiresAt:
                        Date.now() + MIGRATION_OAUTH_SESSION_SECONDS * 1000,
                })
                if (!sessionCookie)
                    return new Response("OAuth is not configured", {
                        status: 503,
                    })

                const response = new Response(null, {
                    status: 302,
                    headers: {
                        Location: migrateRedirect(request, state.repo),
                        "Cache-Control": "no-store",
                    },
                })
                response.headers.append("Set-Cookie", sessionCookie)
                response.headers.append(
                    "Set-Cookie",
                    clearMigrationCookie(request, MIGRATION_OAUTH_STATE_COOKIE),
                )
                return response
            },
        },
    },
})
