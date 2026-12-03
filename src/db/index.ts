import { attachDatabasePool } from "@vercel/functions"
import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"
import { z } from "zod"
import { resolveEnv } from "./env"
import { schema } from "./schema"

/** Create an independent pool; callers must close its $client when finished.
 *  `DATABASE_POOL_MAX` (default 2) bounds one warm instance's share of the
 *  database's connection budget; an explicit `max` wins for the few callers
 *  that need their own pool (test holders, one-off scripts). */
export function createDb(
    databaseUrl = resolveEnv().DATABASE_URL,
    options: { max?: number; applicationName?: string } = {},
) {
    // Parse the URL client-side and pass individual fields to pg to bypass any
    // URL parsing in the bundled `pg-connection-string`. On Vercel the bundled
    // parser interprets `sslmode=verify-full` by trying to `readFileSync('system')`
    // as a CA bundle, which fails with ENOENT and breaks every query.
    // The WHATWG parser keeps an IPv6 host's brackets and leaves the path
    // and credentials percent-encoded; pg wants the bare values.
    const url = new URL(databaseUrl)
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1")
    const max = options.max ?? resolveEnv().DATABASE_POOL_MAX ?? 2
    const isLocalHost =
        host === "localhost" || host === "127.0.0.1" || host === "::1"
    const pool = new Pool({
        host,
        port: url.port ? Number(url.port) : 5432,
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: decodeURIComponent(url.pathname.replace(/^\//, "")),
        // Verify the server certificate. Neon (the Vercel Marketplace
        // default) presents a publicly trusted certificate.
        ssl: !isLocalHost,
        application_name: options.applicationName ?? "margin",
        // Fluid Compute serves many requests per instance and they all draw
        // on this pool, so `max: 1` would turn any slow statement into a
        // failure for every concurrent request on the instance. A small pool
        // lets unrelated requests pass; a pooler in front of the database
        // absorbs the multiplied connection count. Release idle connections
        // after 10 s so quiet instances stop counting against the
        // budget, and fail a starved acquire fast (pg-pool's "timeout
        // exceeded when trying to connect") instead of hanging a request
        // until the function deadline. The same timer bounds the handshake,
        // and a serverless compute waking from suspend or a loaded CI host
        // can take more than 5 s, so 10 s is the floor.
        max,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 10_000,
    })
    // Fluid Compute can freeze the instance before the pool's idle timer
    // fires. Keep it alive through that timeout with `waitUntil`; this does
    // not retry failed handshakes and is inactive outside Vercel.
    attachDatabasePool(pool)
    // pg-pool emits 'error' when the server kills an IDLE connection
    // (managed Postgres maintenance: "terminating connection due to administrator
    // command"). With no listener, Node's EventEmitter turns that into an
    // instance-killing uncaught exception; the pool already discards the dead
    // client, so the right response is a log — the next query dials fresh.
    pool.on("error", (error) => {
        console.warn(`[db] idle connection error: ${error.message}`)
    })
    return drizzle({ client: pool })
}

type Db = ReturnType<typeof createDb>

let instance: Db | undefined

// The proxy target is never queried — every trap reads the lazily created
// instance — it only gives the proxy its type. An unconnected Pool opens no
// socket and reads no environment, so importing this module stays free.
const db = new Proxy<Db>(drizzle({ client: new Pool() }), {
    get(_target, prop) {
        instance ??= createDb()
        const value = Reflect.get(instance, prop, instance)
        return typeof value === "function" ? value.bind(instance) : value
    },
    has(_target, prop) {
        instance ??= createDb()
        return Reflect.has(instance, prop)
    },
})

let replicaInstance: Db | undefined

/** The replica's own pool, or `db` itself without DATABASE_REPLICA_URL. */
function replica(): Db {
    const url = resolveEnv().DATABASE_REPLICA_URL
    if (!url) return db
    replicaInstance ??= createDb(url, { applicationName: "margin-replica" })
    return replicaInstance
}

// Failures the primary would not share: a standby cancelling a query that
// conflicts with recovery (40001, 40P01), and a replica or its pooler that
// cannot be reached (the 08 connection-exception class, 57P03, 57P01,
// 53300, socket errors before Postgres answers, and pg-pool's dial timeout,
// which carries no code). Drizzle wraps a query's pg error in `.cause`.
const replicaFailure = z.union([
    z.object({ code: z.string() }),
    z.object({
        message: z.literal("Connection terminated due to connection timeout"),
    }),
])
const replicaError = z.union([
    z.object({ cause: replicaFailure }),
    replicaFailure,
])
const UNAVAILABLE_CODES = new Set([
    "40001",
    "40P01",
    "57P03",
    "57P01",
    "53300",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
])

/**
 * Run a read of rows that never change once written (a content version's
 * pages, assets and artifacts, keyed by its id) on the replica, and on the
 * primary instead whenever the replica cannot answer it as the primary would:
 *
 * - `missing(result)` is true: a version published a moment ago may not have
 *   reached the replica yet, and caching its empty read would serve a blank
 *   version until the cache dropped it;
 * - the replica is unreachable or cancelled the read for recovery;
 * - every replica connection of this instance is busy, so the read would
 *   queue behind others rather than answer as fast as the primary.
 *
 * Without DATABASE_REPLICA_URL it runs on the primary. Never for a read of
 * anything mutable (a site's status or current version): the replica can be
 * behind.
 */
export async function readOnReplica<T>(
    work: (client: Db) => Promise<T>,
    missing: (result: T) => boolean,
): Promise<T> {
    const client = replica()
    const pool = client.$client
    if (
        client === db ||
        (pool.idleCount === 0 && pool.totalCount >= (pool.options.max ?? 10))
    ) {
        return work(db)
    }
    let result: T
    try {
        result = await work(client)
    } catch (error) {
        const parsed = replicaError.safeParse(error)
        if (!parsed.success) throw error
        const failure = "cause" in parsed.data ? parsed.data.cause : parsed.data
        if (
            "code" in failure &&
            !failure.code.startsWith("08") &&
            !UNAVAILABLE_CODES.has(failure.code)
        ) {
            throw error
        }
        return work(db)
    }
    return missing(result) ? work(db) : result
}

export { db, schema }
