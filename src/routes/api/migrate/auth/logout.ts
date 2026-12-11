import { createFileRoute } from "@tanstack/react-router"
import {
    clearMigrationCookie,
    MIGRATION_OAUTH_SESSION_COOKIE,
} from "@/lib/migrate-oauth"

export const Route = createFileRoute("/api/migrate/auth/logout")({
    server: {
        handlers: {
            POST: async ({ request }) => {
                const fetchSite = request.headers.get("sec-fetch-site")
                if (fetchSite !== null && fetchSite !== "same-origin")
                    return new Response("Forbidden", { status: 403 })
                return new Response(JSON.stringify({ ok: true }), {
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        "Cache-Control": "no-store",
                        "Set-Cookie": clearMigrationCookie(
                            request,
                            MIGRATION_OAUTH_SESSION_COOKIE,
                        ),
                    },
                })
            },
        },
    },
})
