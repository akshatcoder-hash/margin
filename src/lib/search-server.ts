import {
    type AdvancedIndex,
    createSearchAPI,
} from "fumadocs-core/search/server"

const INHERITED_OBJECT_TOKENS = new Set(["constructor", "__proto__"])

/** Create the shared search server and force its lazy index build now. */
export async function createMarginSearchServer({
    language,
    indexes,
}: {
    language: string
    indexes: AdvancedIndex[]
}) {
    const server = createSearchAPI("advanced", {
        language,
        indexes,
        plugins: [
            {
                name: "margin-inherited-object-tokens",
                afterCreate(zbsearch) {
                    // zbsearch 4.0.4 reads inherited keys on plain result
                    // objects while merging frozen and mutable postings. Keep
                    // indexed copies of those tokens behind a NUL suffix,
                    // which user input can never tokenize to, until zbsearch
                    // 4.0.6 can be used. Queries stay unchanged: the plain
                    // token is still a prefix of its guarded indexed form, so
                    // longer forms such as "constructors" keep matching too.
                    const tokenize = zbsearch.tokenizer.tokenize
                    zbsearch.tokenizer.tokenize = (
                        raw,
                        language,
                        prop,
                        withCache,
                    ) => {
                        const tokens = tokenize(raw, language, prop, withCache)
                        if (prop === undefined) return tokens
                        return tokens.map((token) =>
                            INHERITED_OBJECT_TOKENS.has(token)
                                ? `${token}\0`
                                : token,
                        )
                    }
                },
            },
        ],
    })
    // Resolve once the index exists, and surface a failed build as this
    // build's rejection instead of an unhandled one.
    await server.search("", { limit: 1 })
    return server
}
