import type { LookupAddress } from "node:dns"
import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import { z } from "zod"
import { isPublicDocsApiOrigin } from "../types/docs"
import { parseDocsConfig } from "./config"
import {
    isRemoteOpenapiSpecReference,
    MAX_REMOTE_SPEC_BYTES,
    type RemoteOpenapiSpecResolution,
    validateRemoteOpenapiSpecContent,
} from "./openapi"
import {
    isPublicUnicastAddress,
    loadUndici,
    type RemoteFetchHooks,
    type RemoteFetchResponse,
} from "./remote-assets"
import type { DocsSnapshotFile } from "./snapshot"

const MAX_REDIRECTS = 3
const FETCH_TIMEOUT_MS = 10_000
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** Remote spec URLs referenced by docs.json, in first-seen order. */
export function collectRemoteOpenapiSpecUrls(
    files: DocsSnapshotFile[],
): string[] {
    const { config } = parseDocsConfig(files)
    if (!config) return []
    const urls = new Set<string>()
    const add = (value: unknown): void => {
        if (typeof value === "string" && isRemoteOpenapiSpecReference(value))
            urls.add(value)
    }
    const addEntry = (entry: unknown): void => {
        if (typeof entry === "string") {
            add(entry)
            return
        }
        const parsed = z.record(z.string(), z.unknown()).safeParse(entry)
        if (!parsed.success) return
        const spec = parsed.data.spec ?? parsed.data.source
        add(spec)
    }
    const configuredEntries = Array.isArray(config.openapi)
        ? config.openapi
        : config.openapi === undefined
          ? []
          : [config.openapi]
    for (const entry of configuredEntries) addEntry(entry)
    const apiOpenapi = config.api?.openapi
    if (Array.isArray(apiOpenapi)) {
        for (const entry of apiOpenapi) addEntry(entry)
    } else {
        addEntry(apiOpenapi)
    }

    const collectNavRefs = (value: unknown): void => {
        if (Array.isArray(value)) {
            for (const entry of value) collectNavRefs(entry)
            return
        }
        const record = z.record(z.string(), z.unknown()).safeParse(value)
        if (!record.success) return
        for (const [key, entry] of Object.entries(record.data)) {
            if (key === "openapi") {
                if (Array.isArray(entry))
                    for (const item of entry) addEntry(item)
                else addEntry(entry)
            } else collectNavRefs(entry)
        }
    }
    collectNavRefs(config.navigation)
    return [...urls]
}

async function readBodyCapped(
    response: RemoteFetchResponse,
): Promise<Uint8Array | { reason: string }> {
    const declared = Number(response.headers.get("content-length") ?? "0")
    if (Number.isFinite(declared) && declared > MAX_REMOTE_SPEC_BYTES)
        return { reason: "response exceeds the 10MB remote spec cap" }
    if (!response.body) return { reason: "response has no body" }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
            total += value.byteLength
            if (total > MAX_REMOTE_SPEC_BYTES) {
                await reader.cancel()
                return { reason: "response exceeds the 10MB remote spec cap" }
            }
            chunks.push(value)
        }
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
    }
    return bytes
}

type RemoteOpenapiFetchResult =
    | { ok: true; content: string }
    | { ok: false; reason: string }

/** Fetch one remote spec with the same DNS pinning and redirect validation
 * policy as ingest's other network inputs. */
export async function fetchRemoteOpenapiSpec(
    rawUrl: string,
    hooks?: RemoteFetchHooks,
): Promise<RemoteOpenapiFetchResult> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([
            fetchRemoteOpenapiSpecInner(rawUrl, hooks),
            new Promise<RemoteOpenapiFetchResult>((resolve) => {
                timeout = setTimeout(
                    () => resolve({ ok: false, reason: "fetch timed out" }),
                    FETCH_TIMEOUT_MS,
                )
                timeout.unref()
            }),
        ])
    } finally {
        if (timeout) clearTimeout(timeout)
    }
}

async function fetchRemoteOpenapiSpecInner(
    rawUrl: string,
    hooks?: RemoteFetchHooks,
): Promise<RemoteOpenapiFetchResult> {
    const fail = (reason: string) => ({ ok: false as const, reason })
    let current = rawUrl
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        let url: URL
        try {
            url = new URL(current)
        } catch {
            return fail(`invalid URL: ${current}`)
        }
        if (url.protocol !== "https:") return fail("only https URLs admit")
        if (url.username || url.password)
            return fail("URLs with embedded credentials are rejected")
        if (!isPublicDocsApiOrigin(url.origin))
            return fail(`origin is not public: ${url.origin}`)

        const bareHost = url.hostname.replace(/^\[|\]$/g, "")
        const literalFamily = isIP(bareHost)
        let addresses: LookupAddress[]
        if (literalFamily) {
            addresses = [{ address: bareHost, family: literalFamily }]
        } else {
            try {
                addresses = hooks?.resolve
                    ? await hooks.resolve(bareHost)
                    : await Promise.race([
                          lookup(bareHost, { all: true, verbatim: true }),
                          new Promise<never>((_, reject) => {
                              setTimeout(
                                  () => reject(new Error("dns timeout")),
                                  FETCH_TIMEOUT_MS,
                              ).unref()
                          }),
                      ])
            } catch {
                return fail(`hostname did not resolve: ${bareHost}`)
            }
        }
        if (addresses.length === 0)
            return fail(`hostname did not resolve: ${bareHost}`)
        if (!addresses.every((entry) => isPublicUnicastAddress(entry.address)))
            return fail(`host resolves to a non-public address: ${bareHost}`)

        const init: { redirect: "manual"; signal: AbortSignal } = {
            redirect: "manual",
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        }
        let response: RemoteFetchResponse
        const undici = hooks?.fetchImpl ? null : await loadUndici()
        const agent = undici
            ? new undici.Agent({
                  connect: {
                      lookup: (_hostname, _options, callback) =>
                          callback(null, addresses),
                  },
              })
            : null
        try {
            if (hooks?.fetchImpl) {
                response = await hooks.fetchImpl(url.href, init)
            } else if (undici && agent) {
                response = await undici.fetch(url.href, {
                    ...init,
                    dispatcher: agent,
                })
            } else {
                return fail("fetch unavailable")
            }
            if (REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("location")
                if (!location) return fail("redirect without a location")
                current = new URL(location, url).href
                continue
            }
            if (response.status !== 200)
                return fail(`unexpected status ${response.status}`)
            const body = await readBodyCapped(response)
            if (!(body instanceof Uint8Array)) return fail(body.reason)
            return { ok: true, content: new TextDecoder().decode(body) }
        } catch {
            return fail(`fetch failed: ${url.hostname}`)
        } finally {
            if (agent && typeof agent.destroy === "function")
                await agent.destroy()
        }
    }
    return fail("too many redirects")
}

/** Resolve every remote spec referenced by docs.json. A fetch failure falls
 * back to the newest previously ingested copy for the same exact URL when one
 * is available; the failure itself remains a compile diagnostic. */
export async function resolveRemoteOpenapiSpecs(
    files: DocsSnapshotFile[],
    options: {
        fallbacks?: ReadonlyMap<string, string>
        hooks?: RemoteFetchHooks
    } = {},
): Promise<ReadonlyMap<string, RemoteOpenapiSpecResolution>> {
    const urls = collectRemoteOpenapiSpecUrls(files)
    const entries: Array<[string, RemoteOpenapiSpecResolution]> =
        await Promise.all(
            urls.map(async (url) => {
                const fetched = await fetchRemoteOpenapiSpec(url, options.hooks)
                let failureReason: string
                if (fetched.ok) {
                    const invalid = validateRemoteOpenapiSpecContent(
                        fetched.content,
                    )
                    if (invalid === null)
                        return [
                            url,
                            { ok: true, content: fetched.content },
                        ] satisfies [string, RemoteOpenapiSpecResolution]
                    failureReason = invalid
                } else {
                    failureReason = fetched.reason
                }
                const fallback = options.fallbacks?.get(url)
                if (fallback !== undefined)
                    return [
                        url,
                        {
                            ok: true,
                            content: fallback,
                            warning: `remote OpenAPI spec fetch failed (${failureReason}); reusing the last good copy`,
                        },
                    ] satisfies [string, RemoteOpenapiSpecResolution]
                return [url, { ok: false, reason: failureReason }] satisfies [
                    string,
                    RemoteOpenapiSpecResolution,
                ]
            }),
        )
    return new Map(entries)
}
