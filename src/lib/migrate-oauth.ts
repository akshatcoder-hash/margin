import { Buffer } from "node:buffer"
import crypto from "node:crypto"
import { z } from "zod"
import { env } from "@/env"
import { siteScope } from "@/lib/base-path"
import { originFromRequest } from "@/lib/shared"

export const MIGRATION_OAUTH_SESSION_COOKIE = "margin_migration_github"
export const MIGRATION_OAUTH_STATE_COOKIE = "margin_migration_oauth_state"
export const MIGRATION_OAUTH_SESSION_SECONDS = 8 * 60 * 60

export const oauthStateSchema = z.object({
    nonce: z.string().min(16),
    repo: z.string().min(1),
    createdAt: z.number().int().positive(),
})
export type OAuthState = z.infer<typeof oauthStateSchema>

export const oauthSessionSchema = z.object({
    token: z.string().min(1),
    login: z.string().min(1).optional(),
    expiresAt: z.number().int().positive(),
})
export type MigrationGitHubSession = z.infer<typeof oauthSessionSchema>

export function migrationOAuthConfigured(): boolean {
    return Boolean(
        env.MIGRATION_GITHUB_OAUTH_CLIENT_ID &&
            env.MIGRATION_GITHUB_OAUTH_CLIENT_SECRET,
    )
}

function oauthSecret(): string | null {
    return env.MIGRATION_GITHUB_OAUTH_CLIENT_SECRET ?? null
}

function signature(payload: string, secret: string): string {
    return crypto
        .createHmac("sha256", secret)
        .update(payload)
        .digest("base64url")
}

export function sealOAuthPayload(payload: unknown, secret: string): string {
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url")
    return `${encoded}.${signature(encoded, secret)}`
}

export function unsealOAuthPayload<T>(
    value: string,
    secret: string,
    schema: z.ZodType<T>,
): T | null {
    const [encoded, suppliedSignature] = value.split(".")
    if (!encoded || !suppliedSignature) return null
    const expected = Buffer.from(signature(encoded, secret))
    const supplied = Buffer.from(suppliedSignature)
    if (
        expected.length !== supplied.length ||
        !crypto.timingSafeEqual(expected, supplied)
    )
        return null
    try {
        const parsed = schema.safeParse(
            JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
        )
        return parsed.success ? parsed.data : null
    } catch {
        return null
    }
}

function readCookie(request: Request, name: string): string | null {
    for (const part of (request.headers.get("cookie") ?? "").split(";")) {
        const [key, ...rest] = part.trim().split("=")
        if (key === name) return rest.join("=")
    }
    return null
}

function cookiePath(): string {
    return siteScope().getStore()?.basePath || "/"
}

function serializeCookie(
    request: Request,
    input: { name: string; value: string; maxAgeSeconds: number },
): string {
    const parts = [
        `${input.name}=${input.value}`,
        `Path=${cookiePath()}`,
        "HttpOnly",
        "SameSite=Lax",
        `Max-Age=${input.maxAgeSeconds}`,
    ]
    if (originFromRequest(request).startsWith("https://")) parts.push("Secure")
    return parts.join("; ")
}

export function newOAuthState(repo: string): OAuthState {
    return {
        nonce: crypto.randomBytes(24).toString("base64url"),
        repo,
        createdAt: Date.now(),
    }
}

export function oauthStateCookie(
    request: Request,
    state: OAuthState,
): string | null {
    const secret = oauthSecret()
    if (!secret) return null
    return serializeCookie(request, {
        name: MIGRATION_OAUTH_STATE_COOKIE,
        value: sealOAuthPayload(state, secret),
        maxAgeSeconds: 10 * 60,
    })
}

export function readOAuthState(request: Request): OAuthState | null {
    const secret = oauthSecret()
    const value = readCookie(request, MIGRATION_OAUTH_STATE_COOKIE)
    if (!secret || !value) return null
    const state = unsealOAuthPayload(value, secret, oauthStateSchema)
    if (!state || Date.now() - state.createdAt > 10 * 60 * 1000) return null
    return state
}

export function migrationSessionCookie(
    request: Request,
    session: MigrationGitHubSession,
): string | null {
    const secret = oauthSecret()
    if (!secret) return null
    return serializeCookie(request, {
        name: MIGRATION_OAUTH_SESSION_COOKIE,
        value: sealOAuthPayload(session, secret),
        maxAgeSeconds: MIGRATION_OAUTH_SESSION_SECONDS,
    })
}

export function readMigrationSession(
    request: Request,
): MigrationGitHubSession | null {
    const secret = oauthSecret()
    const value = readCookie(request, MIGRATION_OAUTH_SESSION_COOKIE)
    if (!secret || !value) return null
    const session = unsealOAuthPayload(value, secret, oauthSessionSchema)
    if (!session || session.expiresAt <= Date.now()) return null
    return session
}

export function clearMigrationCookie(request: Request, name: string): string {
    return serializeCookie(request, { name, value: "", maxAgeSeconds: 0 })
}
