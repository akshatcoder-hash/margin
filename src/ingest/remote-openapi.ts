import type { LookupAddress } from "node:dns"
import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import ignore from "ignore"
import { parse as parseYaml } from "yaml"
import { z } from "zod"
import { isPublicDocsApiOrigin } from "../types/docs"
import { parseDocsConfig } from "./config"
import {
    isRemoteOpenapiSpecReference,
    MAX_REMOTE_SPEC_BYTES,
    parseOpenapiFrontmatterRef,
    type RemoteOpenapiSpecResolution,
    validateRemoteOpenapiSpecContent,
} from "./openapi"
import {
    isPublicUnicastAddress,
    loadUndici,
    type RemoteFetchHooks,
    type RemoteFetchResponse,
} from "./remote-assets"
import { isSkillPath } from "./skills"
import type { DocsSnapshotFile } from "./snapshot"

const MAX_REDIRECTS = 3
const FETCH_TIMEOUT_MS = 10_000
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const FRONTMATTER_RE = /^---\r?\n(?:---|(.+?)\r?\n---)\r?\n?/s

export const MAX_REMOTE_OPENAPI_SPECS = 16
export const MAX_REMOTE_OPENAPI_TOTAL_BYTES = 32 * 1024 * 1024
export const REMOTE_OPENAPI_FETCH_CONCURRENCY = 4

/** Remote spec URLs referenced by docs.json and page frontmatter, in first-seen order. */
export function collectRemoteOpenapiSpecUrls(
    files: DocsSnapshotFile[],
): string[] {
    const { config } = parseDocsConfig(files)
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
    if (config) {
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
    }

    for (const file of authoredPageFiles(files)) {
        const source = file.content.startsWith("\ufeff")
            ? file.content.slice(1)
            : file.content
        const matter = FRONTMATTER_RE.exec(source)?.[1]
        if (matter === undefined) continue
        let parsed: unknown
        try {
            parsed = parseYaml(matter) ?? {}
        } catch {
            continue
        }
        const frontmatter = z.record(z.string(), z.unknown()).safeParse(parsed)
        if (!frontmatter.success) continue
        const value = frontmatter.data.openapi
        if (typeof value !== "string") continue
        const ref = parseOpenapiFrontmatterRef(value)
        if (ref?.specPath) add(ref.specPath)
    }
    return [...urls]
}

function authoredPageFiles(
    files: DocsSnapshotFile[],
): Array<Extract<DocsSnapshotFile, { kind: "text" }>> {
    const ignoreRules = files
        .filter(
            (file): file is Extract<DocsSnapshotFile, { kind: "text" }> =>
                file.kind === "text" &&
                /^\.(mintignore|docsignore)$/i.test(file.path),
        )
        .sort((a, b) => a.path.localeCompare(b.path))
    const ignoreMatcher = ignore()
    for (const file of ignoreRules) ignoreMatcher.add(file.content)
    const admittedFiles = files.filter((file) => {
        const normalized = file.path.replaceAll("\\", "/").replace(/^\.\//, "")
        return !ignoreMatcher.ignores(normalized)
    })
    const textFiles = admittedFiles.filter(
        (file): file is Extract<DocsSnapshotFile, { kind: "text" }> =>
            file.kind === "text",
    )
    const skillDirectories = textFiles
        .filter((file) => isSkillPath(file.path))
        .map((file) => file.path.replace(/(?:^|\/)[^/]+$/, ""))
        .filter((directory) => directory !== "")
    return textFiles.filter(
        (file) =>
            /\.(mdx|md)$/i.test(file.path) &&
            !/\.agent\.md$/i.test(file.path) &&
            !/^readme\.md$/i.test(file.path) &&
            !/^snippets\//i.test(file.path) &&
            !isSkillPath(file.path) &&
            !skillDirectories.some((directory) =>
                file.path.startsWith(`${directory}/`),
            ),
    )
}

type RemoteSpecByteBudget = {
    remaining: number
    reason: string
}

function byteLimitLabel(bytes: number): string {
    if (bytes % (1024 * 1024) === 0) return `${bytes / 1024 / 1024}MB`
    if (bytes % 1024 === 0) return `${bytes / 1024}KB`
    return `${bytes} bytes`
}

function makeRemoteSpecByteBudget(totalBytes: number): RemoteSpecByteBudget {
    return {
        remaining: totalBytes,
        reason: `remote OpenAPI spec input exceeds the ${byteLimitLabel(totalBytes)} total size limit`,
    }
}

function consumeRemoteSpecBytes(
    budget: RemoteSpecByteBudget,
    byteLength: number,
): boolean {
    if (byteLength > budget.remaining) {
        budget.remaining = 0
        return false
    }
    budget.remaining -= byteLength
    return true
}

async function readBodyCapped(
    response: RemoteFetchResponse,
    byteBudget?: RemoteSpecByteBudget,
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
            if (
                byteBudget &&
                !consumeRemoteSpecBytes(byteBudget, value.byteLength)
            ) {
                await reader.cancel()
                return { reason: byteBudget.reason }
            }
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
    return fetchRemoteOpenapiSpecWithBudget(rawUrl, hooks)
}

async function fetchRemoteOpenapiSpecWithBudget(
    rawUrl: string,
    hooks?: RemoteFetchHooks,
    byteBudget?: RemoteSpecByteBudget,
): Promise<RemoteOpenapiFetchResult> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([
            fetchRemoteOpenapiSpecInner(rawUrl, hooks, byteBudget),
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
    byteBudget?: RemoteSpecByteBudget,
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
            const body = await readBodyCapped(response, byteBudget)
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

/** Resolve every remote spec referenced by docs.json or page frontmatter.
 * Specs are deduplicated and admitted in first-seen order under count,
 * aggregate input-byte, and fetch-concurrency caps. Limit failures are
 * compile violations. Other fetch failures fall back to the newest previously
 * ingested copy for the same exact URL when one is available; the failure
 * itself remains a compile diagnostic. */
export async function resolveRemoteOpenapiSpecs(
    files: DocsSnapshotFile[],
    options: {
        fallbacks?: ReadonlyMap<string, string>
        hooks?: RemoteFetchHooks
    } = {},
): Promise<ReadonlyMap<string, RemoteOpenapiSpecResolution>> {
    const urls = collectRemoteOpenapiSpecUrls(files)
    const byteBudget = makeRemoteSpecByteBudget(MAX_REMOTE_OPENAPI_TOTAL_BYTES)
    const resolveOne = async (
        url: string,
    ): Promise<RemoteOpenapiSpecResolution> => {
        const fetched = await fetchRemoteOpenapiSpecWithBudget(
            url,
            options.hooks,
            byteBudget,
        )
        let failureReason: string
        if (fetched.ok) {
            const invalid = validateRemoteOpenapiSpecContent(fetched.content)
            if (invalid === null) return { ok: true, content: fetched.content }
            failureReason = invalid
        } else {
            failureReason = fetched.reason
        }
        const fallback = options.fallbacks?.get(url)
        if (fallback !== undefined) {
            if (
                !consumeRemoteSpecBytes(
                    byteBudget,
                    Buffer.byteLength(fallback, "utf8"),
                )
            )
                return { ok: false, reason: byteBudget.reason, limit: true }
            return {
                ok: true,
                content: fallback,
                warning: `remote OpenAPI spec fetch failed (${failureReason}); reusing the last good copy`,
            }
        }
        return failureReason === byteBudget.reason
            ? { ok: false, reason: failureReason, limit: true as const }
            : { ok: false, reason: failureReason }
    }

    const entries = new Map<string, RemoteOpenapiSpecResolution>()
    const queue = urls.slice(0, MAX_REMOTE_OPENAPI_SPECS)
    await Promise.all(
        Array.from(
            {
                length: Math.min(
                    REMOTE_OPENAPI_FETCH_CONCURRENCY,
                    queue.length,
                ),
            },
            async () => {
                for (let url = queue.shift(); url; url = queue.shift())
                    entries.set(url, await resolveOne(url))
            },
        ),
    )
    const countLimitReason = `remote OpenAPI spec count exceeds the ${MAX_REMOTE_OPENAPI_SPECS} unique-spec limit`
    return new Map(
        urls.map((url) => [
            url,
            entries.get(url) ?? {
                ok: false,
                reason: countLimitReason,
                limit: true,
            },
        ]),
    )
}
