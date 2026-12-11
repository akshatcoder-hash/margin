import { beforeAll, describe, expect, it } from "vitest"

process.env.SITE_ORIGIN ??= "https://margin.example"
process.env.MIGRATION_GITHUB_OAUTH_CLIENT_ID ??= "test-client-id"
process.env.MIGRATION_GITHUB_OAUTH_CLIENT_SECRET ??= "test-client-secret"

let oauth: typeof import("@/lib/migrate-oauth")

beforeAll(async () => {
    oauth = await import("@/lib/migrate-oauth")
})

describe("migration OAuth session cookies", () => {
    it("round-trips a signed session", () => {
        const session = {
            token: "github-user-token",
            login: "octocat",
            expiresAt: Date.now() + 60_000,
        }
        const cookie = oauth.migrationSessionCookie(
            new Request("https://margin.example/migrate"),
            session,
        )
        expect(cookie).toBeTruthy()
        const value = cookie?.split(";")[0].split("=").slice(1).join("=")
        const request = new Request("https://margin.example/migrate", {
            headers: {
                cookie: `${oauth.MIGRATION_OAUTH_SESSION_COOKIE}=${value}`,
            },
        })

        expect(oauth.readMigrationSession(request)).toEqual(session)
        expect(cookie).toContain("HttpOnly")
        expect(cookie).toContain("SameSite=Lax")
        expect(cookie).toContain("Secure")
    })

    it("rejects a tampered session", () => {
        const session = {
            token: "github-user-token",
            expiresAt: Date.now() + 60_000,
        }
        const cookie = oauth.migrationSessionCookie(
            new Request("https://margin.example/migrate"),
            session,
        )
        const value = cookie?.split(";")[0].split("=").slice(1).join("=") ?? ""
        const tampered = `${value.slice(0, -1)}${value.endsWith("a") ? "b" : "a"}`
        const request = new Request("https://margin.example/migrate", {
            headers: {
                cookie: `${oauth.MIGRATION_OAUTH_SESSION_COOKIE}=${tampered}`,
            },
        })

        expect(oauth.readMigrationSession(request)).toBeNull()
    })

    it("rejects an expired session", () => {
        const session = {
            token: "github-user-token",
            expiresAt: Date.now() - 1,
        }
        const cookie = oauth.migrationSessionCookie(
            new Request("https://margin.example/migrate"),
            session,
        )
        const value = cookie?.split(";")[0].split("=").slice(1).join("=")
        const request = new Request("https://margin.example/migrate", {
            headers: {
                cookie: `${oauth.MIGRATION_OAUTH_SESSION_COOKIE}=${value}`,
            },
        })

        expect(oauth.readMigrationSession(request)).toBeNull()
    })
})
