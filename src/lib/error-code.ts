/** Read Node-style error codes without asserting the error's type. */
export function errorCode(error: unknown): string | null {
    if (typeof error !== "object" || error === null || !("code" in error))
        return null
    return typeof error.code === "string" ? error.code : null
}
