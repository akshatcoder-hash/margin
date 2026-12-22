const mockPath = `${import.meta.dirname}/remote-openapi-test-undici.ts`

Bun.plugin({
    name: "remote-openapi-test",
    setup(build) {
        build.onResolve({ filter: /^undici(?:\/index\.js)?$/ }, () => ({
            path: mockPath,
        }))
    },
})
