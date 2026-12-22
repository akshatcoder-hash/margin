export class Agent {
    async destroy(): Promise<void> {}
}

export async function fetch(
    _url: string,
    init: { signal: AbortSignal },
): Promise<Response> {
    const target = process.env.REMOTE_OPENAPI_TEST_FETCH_URL
    if (!target) throw new Error("REMOTE_OPENAPI_TEST_FETCH_URL is not set")
    return globalThis.fetch(target, { signal: init.signal })
}
