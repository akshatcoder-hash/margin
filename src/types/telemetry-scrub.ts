// The redaction every error and span gets before it leaves the server: tokens
// in URLs, paths and text, credential headers and attribute values.
// Structural typing keeps the OpenTelemetry SDK and posthog-node types out,
// and zod/mini keeps the module small.

import {
    array,
    looseObject,
    number,
    object,
    optional,
    record,
    safeParse,
    string,
    union,
    unknown,
} from "zod/mini"

const SENSITIVE_HEADER_KEYS = new Set([
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-review-token",
])

// Lowercased query/fragment param names that may carry a credential.
export const TOKEN_PARAM_KEYS = new Set([
    "auditlogintoken",
    "token",
    "logintoken",
    // The workspace-invite signup capability (?invitation= on /invite).
    "invitation",
    "access_token",
    "refresh_token",
    "id_token",
    "client_secret",
    "api_key",
    "apikey",
    "secret",
    "password",
    "code",
    // PII, not a credential: an address in a link (the audit CTA once put
    // one in ?email=) must not reach telemetry.
    "email",
])

// Keys whose VALUE is redacted when they appear as an exception property or
// span attribute key. Everything in TOKEN_PARAM_KEYS except "code":
// ?code= is an OAuth credential in a URL, but `code` as an attribute key is
// almost always an error code (the API's error middleware logs rely on it).
const SENSITIVE_ATTRIBUTE_KEYS = new Set(
    [...TOKEN_PARAM_KEYS].filter((key) => key !== "code"),
)

// Invitation tokens ride the URL PATH, not a query param
// (/invite/<256-bit token>). Redact the segment wherever a URL or bare
// pathname appears.
export const TOKEN_PATH_RE = /(\/invite\/)[^/?#]+/g

const REDACTED = "[redacted]"

// URL userinfo (`postgres://user:secret@host`): connection strings surface in
// driver/ORM error messages, and `new URL()` keeps the password on the
// parsed object, so strip the whole userinfo before any other handling.
const URL_USERINFO_RE = /(\/\/)[^/@\s]+@/g

interface SpanLike {
    readonly name: string
    readonly attributes: Record<string, unknown>
    // Span events (exceptions) and links carry attribute bags too, and an
    // error status carries the raw error text (the AI SDK's onError).
    readonly events: ReadonlyArray<{ attributes?: Record<string, unknown> }>
    readonly links: ReadonlyArray<{ attributes?: Record<string, unknown> }>
    readonly status: { message?: string }
}

/**
 * Redact tokens from an OpenTelemetry span before it is exported: names
 * carry URLs (`GET /invite/<token>`) and attributes carry `url.full`,
 * `url.query` and header values. It mutates the span (ReadableSpan types its
 * name readonly, but the SDK span's field is writable), so the exporter sees
 * the redacted values.
 */
export function scrubSpan(span: SpanLike): void {
    Reflect.set(
        span,
        "name",
        looksLikeUrl(span.name) ? redactUrl(span.name) : redactText(span.name),
    )
    redactDataBag(span.attributes)
    for (const item of [...span.events, ...span.links]) {
        redactDataBag(item.attributes)
    }
    if (typeof span.status.message === "string") {
        span.status.message = redactText(span.status.message)
    }
}

const exceptionListSchema = array(looseObject({ value: optional(string()) }))

/**
 * posthog-node's beforeSend for the framework's client: an `$exception`'s
 * messages are scrubbed like text and every other property is redacted as a
 * data bag. Stack frames pass through: they hold file paths and code, not
 * request data. Analytics events are left as observability.ts built them.
 */
export function scrubException<
    T extends { event: string; properties?: Record<string, unknown> },
>(event: T): T {
    if (event.event !== "$exception" || !event.properties) return event
    const { $exception_list: exceptions, ...rest } = event.properties
    redactDataBag(rest)
    const list = safeParse(exceptionListSchema, exceptions)
    event.properties = {
        ...rest,
        ...(list.success
            ? {
                  $exception_list: list.data.map((exception) =>
                      exception.value === undefined
                          ? exception
                          : {
                                ...exception,
                                value: redactText(exception.value),
                            },
                  ),
              }
            : exceptions === undefined
              ? {}
              : { $exception_list: exceptions }),
    }
    return event
}

// Plain objects only: class instances, Dates, Maps and the like are left
// as-is rather than flattened through Object.entries.
const plainRecordSchema = record(string(), unknown())

// Data bags are not flat: exception properties and span attributes can carry
// nested payloads. Rebuild the value tree, redacting sensitive keys and every
// string — a token can hide in a stringified JSON blob that doesn't look like
// a URL. Three levels deep.
function redactValue(value: unknown, depth: number): unknown {
    if (typeof value === "string") {
        return looksLikeUrl(value) ? redactUrl(value) : redactText(value)
    }
    if (depth <= 0) {
        return value
    }
    if (Array.isArray(value)) {
        return value.map((item) => redactValue(item, depth - 1))
    }
    const record = safeParse(plainRecordSchema, value)
    if (record.success) {
        const rebuilt: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(record.data)) {
            const lowered = key.toLowerCase()
            rebuilt[key] =
                SENSITIVE_HEADER_KEYS.has(lowered) ||
                SENSITIVE_ATTRIBUTE_KEYS.has(lowered)
                    ? REDACTED
                    : redactValue(item, depth - 1)
        }
        return rebuilt
    }
    return value
}

// Span attributes name headers `http.request.header.<name>`.
const HEADER_ATTRIBUTE_PREFIX_RE = /^http\.(?:request|response)\.header\./

function redactDataBag(data: Record<string, unknown> | undefined): void {
    if (!data) return
    for (const key of Object.keys(data)) {
        const lowered = key
            .toLowerCase()
            .replace(HEADER_ATTRIBUTE_PREFIX_RE, "")
        if (
            SENSITIVE_HEADER_KEYS.has(lowered) ||
            SENSITIVE_ATTRIBUTE_KEYS.has(lowered)
        ) {
            data[key] = REDACTED
            continue
        }
        data[key] = redactValue(data[key], 3)
    }
}

function looksLikeUrl(value: string): boolean {
    return value.includes("://") || value.startsWith("/")
}

// Free-text redaction for messages: token query params and invite path
// segments, without requiring the whole string to parse as a URL. The prefix
// class also covers key=value pairs at string start, after whitespace, or in
// cookie-style lists, such as a "token=..." in an error message.
const TOKEN_PARAM_TEXT_RE = new RegExp(
    `((?:^|[?&#;,\\s])(?:${[...TOKEN_PARAM_KEYS].join("|")})=)[^&#;\\s]+`,
    "gi",
)

export function redactText(value: string): string {
    return value
        .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
        .replace(TOKEN_PATH_RE, `$1${REDACTED}`)
        .replace(TOKEN_PARAM_TEXT_RE, `$1${REDACTED}`)
}

export function redactUrl(value: string): string {
    const pathRedacted = value
        .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
        .replace(TOKEN_PATH_RE, `$1${REDACTED}`)
    try {
        const url = new URL(pathRedacted, "http://redacted.invalid")
        let changed = pathRedacted !== value
        for (const key of [...url.searchParams.keys()]) {
            if (TOKEN_PARAM_KEYS.has(key.toLowerCase())) {
                url.searchParams.set(key, REDACTED)
                changed = true
            }
        }
        // Drop the fragment outright — the audit login token rides there.
        if (url.hash) {
            url.hash = ""
            changed = true
        }
        if (!changed) return value
        return pathRedacted.startsWith("/")
            ? `${url.pathname}${url.search}`
            : url.toString()
    } catch {
        return pathRedacted
    }
}

const errorChainLinkSchema = object({
    code: optional(union([string(), number()])),
    message: optional(string()),
    cause: optional(unknown()),
})

/** The database rejected the login role: pg 28000, pg 28P01 (Neon's answer
 *  for a deleted branch's role), or Neon's "endpoint could not be found",
 *  anywhere in the `cause` chain (Drizzle wraps the pg error as
 *  "Failed query: ..."). Outside production this is a torn-down preview
 *  database (its PR merged or closed) — expected state, not a bug. In
 *  production the same signal is an outage, so callers gate on environment. */
export function isDatabaseLoginRejected(error: unknown): boolean {
    let current = error
    for (let depth = 0; depth < 5 && current; depth += 1) {
        const link = safeParse(errorChainLinkSchema, current)
        if (!link.success) return false
        if (
            String(link.data.code) === "28000" ||
            String(link.data.code) === "28P01" ||
            /endpoint could not be found/i.test(link.data.message ?? "")
        ) {
            return true
        }
        current = link.data.cause
    }
    return false
}
