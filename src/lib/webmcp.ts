import type {} from "webmcp-types"

/** Static tool metadata so crawlers and agent scanners can discover the
 *  schema without executing the lazy WebMCP registration chunk. */
export const WEBMCP_STATIC_TOOL = {
    name: "search_docs",
    description:
        "Search this documentation site. Results are scoped to the version and locale of the page currently open. Returns bounded matches with url, type (page|heading|text), a content snippet, and breadcrumbs.",
    inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
            query: { type: "string", minLength: 1, maxLength: 200 },
            limit: { type: "integer", minimum: 1, maximum: 20 },
        },
        required: ["query"],
        additionalProperties: false,
    },
}

/** Load and register a component's WebMCP tools only when the feature is on
 *  for this viewer AND the browser is Chrome or Edge and exposes
 *  `document.modelContext`, so every other browser never downloads the tool
 *  chunk. `enabled` is the site's
 *  WebMCP setting as evaluated by the route loader; `undefined` is treated
 *  as off. `register` dynamically imports the tools module and registers
 *  them with the given signal; returns the effect cleanup, which aborts it.
 *  A failed chunk load is logged to the console: the browser reports no
 *  errors (the framework's error tracking is server-side).
 *
 *  useEffect(() => loadWebmcpTools(webmcp, (signal) =>
 *      import("./x-webmcp").then((tools) => tools.registerXTools(..., signal)),
 *  ), [webmcp, ...]) */
export function loadWebmcpTools(
    enabled: boolean | undefined,
    register: (signal: AbortSignal) => Promise<void>,
) {
    // WebMCP ships to Chrome and Edge only for now (a host supplies its origin
    // trial tokens through the headMeta extension); Chromium-based Opera and
    // Samsung also match.
    const chromeOrEdge = /Chrome\/|Edg\//.test(navigator.userAgent)
    if (enabled !== true || !chromeOrEdge || !document.modelContext) return
    const registration = new AbortController()
    register(registration.signal).catch((error: unknown) => {
        console.error("WebMCP: loading tools failed", error)
    })
    return () => registration.abort()
}
