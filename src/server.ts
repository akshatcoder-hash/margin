import { SpanKind, SpanStatusCode } from "@opentelemetry/api"
import {
    createStartHandler,
    defaultStreamHandler,
} from "@tanstack/react-start/server"
import { createServerEntry } from "@tanstack/react-start/server-entry"
import { waitUntil } from "@vercel/functions"
import { extensions } from "#docs-extensions"
import { agentConfig } from "@/lib/agent.config"
import { type SiteScope, siteScope, stripBase, withBase } from "@/lib/base-path"
import { surfaceOf } from "@/types/telemetry"
import {
    captureException,
    flushTelemetry,
    startTracing,
    tracer,
    withRequestReports,
} from "./instrument"

// The tracer provider must be registered before the handler serves
// anything. An explicit call, not a side-effect import, which would be
// tree-shaken.
startTracing()

// The build manifest's script and stylesheet URLs are root-relative
// (/_margin/assets/…). One deployment serves sites at different base paths,
// so they are prefixed per request rather than cached once.
const handler = createStartHandler({
    handler: defaultStreamHandler,
    transformAssets: { transform: ({ url }) => withBase(url), cache: false },
})

/** Vercel's own health check (GET /_vercel/ping from 127.0.0.1, no user
 *  agent) is never a visit, and a span for each would fill the traces. */
const VERCEL_PING_PATH = "/_vercel/ping"

/**
 * Serve one request inside its span, named by its method and surface
 * (types/telemetry.ts), so a trace view groups pages, agent files and API
 * routes rather than every URL. Loader, middleware and server-function
 * errors are reported by start.ts's error middlewares; an SSR rendering
 * error is not covered by them and is reported here. The span's end
 * schedules the flush that sends it; a streaming answer's spans end later
 * and flush again (routes/api.chat.ts).
 */
async function serve(request: Request): Promise<Response> {
    const url = new URL(request.url)
    // MCP clients configured before a site moved here post to /mcp. Only
    // the POST is taken over: a GET of /mcp may be a docs page of that name.
    const served =
        request.method === "POST" && url.pathname === "/mcp"
            ? new Request(new URL(`/api/mcp${url.search}`, url), request)
            : request
    const { pathname } = new URL(served.url)
    if (pathname === VERCEL_PING_PATH) return handler(served)
    const surface = /^\/_serverFn(?:\/|$)/.test(pathname)
        ? "server_fn"
        : surfaceOf(pathname)
    return withRequestReports(() =>
        tracer().startActiveSpan(
            `${served.method} ${surface}`,
            {
                kind: SpanKind.SERVER,
                attributes: {
                    "http.request.method": served.method,
                    "url.path": pathname,
                },
            },
            async (span) => {
                try {
                    const response = await handler(served)
                    span.setAttribute(
                        "http.response.status_code",
                        response.status,
                    )
                    if (response.status >= 500)
                        span.setStatus({ code: SpanStatusCode.ERROR })
                    return response
                } catch (error) {
                    captureException(error, { request: served })
                    span.setStatus({ code: SpanStatusCode.ERROR })
                    throw error
                } finally {
                    // A span the sampler left out (or with tracing off) has
                    // nothing to send, and keeps the function alive no longer.
                    const sampled = span.isRecording()
                    span.end()
                    // After the response head: the delay lets the spans that end
                    // with it join the batch.
                    if (sampled)
                        waitUntil(
                            new Promise((resolve) =>
                                setTimeout(resolve, 150),
                            ).then(flushTelemetry),
                        )
                }
            },
        ),
    )
}

/**
 * Custom server entry so each request runs in its span and reports SSR
 * rendering errors (serve above), and so a site can
 * serve under a base path (`SiteResolution.basePath`, e.g. "/docs" behind
 * its owner's proxy). Requests outside the base path get a 308 to the same
 * path under it; requests inside it are routed with the prefix removed, so
 * middleware, routes and loaders see root-relative paths, and run in the
 * site scope `withBase` and `siteUrlFromRequest` read (lib/base-path.ts).
 * Responses pass through untouched: every redirect names its public
 * target at its source (`withBase` on an internal path), because a
 * `Location` that starts with the base path is not thereby prefixed (under
 * "/help", the internal page /help/x redirects to /help/help/x).
 */
export default createServerEntry({
    fetch: async (request) => {
        // Every request takes this step, short-circuited ones included: the
        // extension's short-circuits see the stripped path (start.ts), so an
        // answer meant for /docs/x is never reachable at /x. A site lookup
        // that fails serves at the root, and the handler answers as it would
        // without a base path (source.ts surfaces the same failure).
        const resolution = await extensions
            .resolveSite(request)
            .catch(() => null)
        const scope: SiteScope = resolution
            ? {
                  basePath: resolution.basePath,
                  publicOrigin: resolution.publicOrigin,
                  site: resolution.site,
                  versionSelector: resolution.versionSelector,
                  preview: resolution.preview,
              }
            : { basePath: "", publicOrigin: null }
        // A noindex site marks every response it serves, whichever route or
        // middleware produced it, so no surface (HTML, .md, llms*, search,
        // MCP, sitemaps) can forget. Cached like any other response: the
        // host purges the site when the flag changes.
        const respond = async (served: Request): Promise<Response> => {
            const response = await siteScope().run(scope, () => serve(served))
            if (!resolution?.noindex) return response
            const marked = new Response(response.body, response)
            marked.headers.set("X-Robots-Tag", "noindex")
            return marked
        }
        if (!scope.basePath) return respond(request)

        const url = new URL(request.url)
        const inner = stripBase(url.pathname, scope.basePath)
        // Built files stay at /_margin/assets/ too: the static handler serves
        // them there, and a miss must stay a 404 rather than redirect back
        // under the base path (vite.config.ts maps /<base>/_margin/assets/
        // onto it). A path that starts with "//" once the base path is
        // removed would parse as a host below (/docs//guide served the
        // home page), so it redirects to its single-slash spelling, as the
        // router answers //guide at the root.
        if (
            (inner === null && !url.pathname.startsWith("/_margin/assets/")) ||
            inner?.startsWith("//")
        ) {
            // Links from before the site moved under its base path keep
            // working. Shared like a page (the extension's cache tag purges
            // it when the base path changes); never stored by browsers.
            const { cacheTag, preview } = extensions.requestPolicy(request)
            const path = (inner ?? url.pathname).replace(/^\/+/, "/")
            const headers = new Headers({
                Location: `${scope.basePath}${path === "/" ? "" : path}${url.search}`,
                "Cache-Control": preview
                    ? "private, no-store"
                    : agentConfig.cache.header,
            })
            // Tagged like start.ts tags a page: a tag with a comma or past
            // Vercel's 256 chars is dropped, never split or truncated.
            if (
                !preview &&
                cacheTag &&
                cacheTag.length <= 256 &&
                !cacheTag.includes(",")
            )
                headers.set("Vercel-Cache-Tag", cacheTag)
            return new Response(null, { status: 308, headers })
        }

        return respond(
            inner === null
                ? request
                : new Request(new URL(`${inner}${url.search}`, url), request),
        )
    },
})
