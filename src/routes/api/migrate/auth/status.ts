import { createFileRoute } from "@tanstack/react-router"
import {
    migrationOAuthConfigured,
    readMigrationSession,
} from "@/lib/migrate-oauth"

export const Route = createFileRoute("/api/migrate/auth/status")({
    server: {
        handlers: {
            GET: async ({ request }) => {
                const session = readMigrationSession(request)
                return Response.json(
                    {
                        configured: migrationOAuthConfigured(),
                        connected: session !== null,
                        login: session?.login ?? null,
                    },
                    { headers: { "Cache-Control": "no-store" } },
                )
            },
        },
    },
})
