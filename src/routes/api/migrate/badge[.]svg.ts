import { createFileRoute } from "@tanstack/react-router"

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="28" role="img" aria-label="Migrate to Margin"><rect width="168" height="28" rx="6" fill="#2563eb"/><text x="14" y="18.5" fill="#fff" font-family="Inter,Arial,sans-serif" font-size="12" font-weight="650">Migrate to Margin</text><path d="M139 8l10 6-10 6v-4h-12v-4h12V8z" fill="#fff"/></svg>`

export const Route = createFileRoute("/api/migrate/badge.svg")({
    server: {
        handlers: {
            GET: () =>
                new Response(svg, {
                    headers: {
                        "Content-Type": "image/svg+xml; charset=utf-8",
                        "Cache-Control": "public, max-age=86400, immutable",
                    },
                }),
        },
    },
})
