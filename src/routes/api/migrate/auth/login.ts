import { createFileRoute } from "@tanstack/react-router"
import { env } from "@/env"
import { siteUrlFromRequest } from "@/lib/base-path"
import {
    migrationOAuthConfigured,
    newOAuthState,
    oauthStateCookie,
} from "@/lib/migrate-oauth"
import { parseGitHubRepoInput } from "@/lib/migrate-one-click"

export const Route = createFileRoute("/api/migrate/auth/login")({
    server: {
        handlers: {
            GET: async ({ request }) => {
                const clientId = env.MIGRATION_GITHUB_OAUTH_CLIENT_ID
                if (!migrationOAuthConfigured() || !clientId) {
                    return Response.json(
                        {
                            error: "oauth_not_configured",
                            message:
                                "Set MIGRATION_GITHUB_OAUTH_CLIENT_ID and MIGRATION_GITHUB_OAUTH_CLIENT_SECRET on the Margin deployment.",
                        },
                        { status: 503 },
                    )
                }
                const url = new URL(request.url)
                const ref = parseGitHubRepoInput(
                    url.searchParams.get("repo") ?? "",
                )
                const repo = ref ? `${ref.owner}/${ref.repo}` : ""
                const state = newOAuthState(repo)
                const stateCookie = oauthStateCookie(request, state)
                if (!stateCookie)
                    return new Response("OAuth is not configured", {
                        status: 503,
                    })

                const redirectUri = `${siteUrlFromRequest(request)}/api/migrate/auth/callback`
                const authorizeUrl = new URL(
                    "https://github.com/login/oauth/authorize",
                )
                authorizeUrl.searchParams.set("client_id", clientId)
                authorizeUrl.searchParams.set("redirect_uri", redirectUri)
                authorizeUrl.searchParams.set("scope", "repo")
                authorizeUrl.searchParams.set("state", state.nonce)

                return new Response(null, {
                    status: 302,
                    headers: {
                        Location: authorizeUrl.toString(),
                        "Set-Cookie": stateCookie,
                        "Cache-Control": "no-store",
                    },
                })
            },
        },
    },
})
