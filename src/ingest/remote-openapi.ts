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
    const { config, authoredOpenapiEntryCount, sourceOrderApiOpenapi } =
        parseDocsConfig(files)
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
        const allConfiguredEntries = Array.isArray(config.openapi)
            ? config.openapi
            : config.openapi === undefined
              ? []
              : [config.openapi]
        const configuredEntries = allConfiguredEntries.slice(
            0,
            authoredOpenapiEntryCount ?? allConfiguredEntries.length,
        )
        for (const entry of configuredEntries) addEntry(entry)
        const apiOpenapi = sourceOrderApiOpenapi ?? config.api?.openapi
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

function byteLimitLabel(bytes: number): string {
    if (bytes % (1024 * 1024) === 0) return `${bytes / 1024 / 1024}MB`
    if (bytes % 1024 === 0) return `${bytes / 1024}KB`
    return `${bytes} bytes`
}

function totalSizeLimitReason(url: string): string {
    return `remote OpenAPI spec input exceeds the ${byteLimitLabel(MAX_REMOTE_OPENAPI_TOTAL_BYTES)} total size limit: ${url}`
}

function countLimitReason(url: string): string {
    return `remote OpenAPI spec count exceeds the ${MAX_REMOTE_OPENAPI_SPECS} unique-spec limit: ${url}`
}

async function readBodyCapped(
    response: RemoteFetchResponse,
    parentSignal: AbortSignal,
): Promise<Uint8Array | { reason: string }> {
    const declared = Number(response.headers.get("content-length") ?? "0")
    if (Number.isFinite(declared) && declared > MAX_REMOTE_SPEC_BYTES)
        return { reason: "response exceeds the 10MB remote spec cap" }
    if (!response.body) return { reason: "response has no body" }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        if (parentSignal.aborted) {
            await reader.cancel()
            return { reason: "fetch timed out" }
        }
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
    const controller = new AbortController()
    try {
        return await Promise.race([
            fetchRemoteOpenapiSpecInner(rawUrl, hooks, controller.signal),
            new Promise<RemoteOpenapiFetchResult>((resolve) => {
                timeout = setTimeout(() => {
                    controller.abort()
                    resolve({ ok: false, reason: "fetch timed out" })
                }, FETCH_TIMEOUT_MS)
                timeout.unref()
            }),
        ])
    } finally {
        if (timeout) clearTimeout(timeout)
    }
}

async function fetchRemoteOpenapiSpecInner(
    rawUrl: string,
    hooks: RemoteFetchHooks | undefined,
    parentSignal: AbortSignal,
): Promise<RemoteOpenapiFetchResult> {
    const fail = (reason: string) => ({ ok: false as const, reason })
    let current = rawUrl
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (parentSignal.aborted) return fail("fetch timed out")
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
            signal: parentSignal,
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
            const body = await readBodyCapped(response, parentSignal)
            if (!(body instanceof Uint8Array)) return fail(body.reason)
            return { ok: true, content: new TextDecoder().decode(body) }
        } catch {
            if (parentSignal.aborted) return fail("fetch timed out")
            return fail(`fetch failed: ${url.hostname}`)
        } finally {
            if (agent && typeof agent.destroy === "function")
                await agent.destroy()
        }
    }
    return fail("too many redirects")
}

type RemoteSpecFetchOutcome =
    | { ok: true; content: string }
    | { ok: false; reason: string }

/** Resolve every remote spec referenced by docs.json or page frontmatter.
 * Specs are deduplicated and admitted in first-seen order under count,
 * aggregate input-byte, and fetch-concurrency caps. References skipped by a
 * limit remain compile warnings. Other fetch failures fall back to the newest
 * previously ingested copy for the same exact URL when one is available; the
 * failure itself remains a compile diagnostic. */
export async function resolveRemoteOpenapiSpecs(
    files: DocsSnapshotFile[],
    options: {
        loadFallback?: (url: string) => Promise<string | undefined>
        hooks?: RemoteFetchHooks
    } = {},
): Promise<ReadonlyMap<string, RemoteOpenapiSpecResolution>> {
    const urls = collectRemoteOpenapiSpecUrls(files)
    const candidates = urls.slice(0, MAX_REMOTE_OPENAPI_SPECS)
    const loadFallback = options.loadFallback ?? (async () => undefined)

    const fetchCandidate = async (
        url: string,
    ): Promise<RemoteSpecFetchOutcome> => {
        const fetched = await fetchRemoteOpenapiSpec(url, options.hooks)
        if (!fetched.ok) return { ok: false, reason: fetched.reason }
        const invalid = validateRemoteOpenapiSpecContent(fetched.content)
        if (invalid !== null) return { ok: false, reason: invalid }
        return { ok: true, content: fetched.content }
    }

    let remainingBytes = MAX_REMOTE_OPENAPI_TOTAL_BYTES
    const admitOutcome = async (
        url: string,
        outcome: RemoteSpecFetchOutcome,
    ): Promise<RemoteOpenapiSpecResolution> => {
        let content: string
        let warning: string | undefined
        if (outcome.ok) {
            content = outcome.content
        } else {
            const fallback = await loadFallback(url)
            if (fallback === undefined)
                return { ok: false, reason: outcome.reason }
            content = fallback
            warning = `remote OpenAPI spec fetch failed (${outcome.reason}); reusing the last good copy`
        }
        const byteLength = Buffer.byteLength(content, "utf8")
        if (byteLength > remainingBytes)
            return { ok: false, reason: totalSizeLimitReason(url) }
        remainingBytes -= byteLength
        return warning ? { ok: true, content, warning } : { ok: true, content }
    }

    let availableSlots = REMOTE_OPENAPI_FETCH_CONCURRENCY
    const slotWaiters: Array<() => void> = []
    const acquireSlot = async (): Promise<void> => {
        if (availableSlots > 0) {
            availableSlots -= 1
            return
        }
        await new Promise<void>((resolve) => slotWaiters.push(resolve))
    }
    const releaseSlot = (): void => {
        const next = slotWaiters.shift()
        if (next) next()
        else availableSlots += 1
    }

    const outcomes = new Map<number, RemoteSpecFetchOutcome>()
    const completionWaiters: Array<() => void> = []
    const signalCompletion = (): void => {
        for (const wake of completionWaiters.splice(0)) wake()
    }
    const tasks = candidates.map((url, index) =>
        (async () => {
            await acquireSlot()
            const outcome = await fetchCandidate(url).catch(
                (): RemoteSpecFetchOutcome => ({
                    ok: false,
                    reason: "fetch failed",
                }),
            )
            outcomes.set(index, outcome)
            signalCompletion()
        })(),
    )

    const entries = new Map<string, RemoteOpenapiSpecResolution>()
    for (let index = 0; index < candidates.length; index++) {
        while (!outcomes.has(index)) {
            await new Promise<void>((resolve) =>
                completionWaiters.push(resolve),
            )
        }
        const outcome = outcomes.get(index)
        outcomes.delete(index)
        const url = candidates[index]
        if (!outcome || !url) continue
        try {
            entries.set(url, await admitOutcome(url, outcome))
        } finally {
            releaseSlot()
        }
    }
    await Promise.all(tasks)

    for (const url of urls.slice(MAX_REMOTE_OPENAPI_SPECS))
        entries.set(url, { ok: false, reason: countLimitReason(url) })
    return entries
}
