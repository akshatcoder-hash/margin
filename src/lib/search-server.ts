import {
    type AdvancedIndex,
    createSearchAPI,
} from "fumadocs-core/search/server"

const INHERITED_OBJECT_TOKENS = ["constructor", "__proto__"]

function guardInheritedObjectToken(token: string) {
    for (const inheritedToken of INHERITED_OBJECT_TOKENS) {
        if (token.startsWith(inheritedToken)) {
            return `${inheritedToken}\0${token.slice(inheritedToken.length)}`
        }
    }
    return token
}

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
                    // objects while merging frozen and mutable postings.
                    // Insert a NUL after those keys and after that prefix in
                    // longer forms, uniformly in indexed text and queries.
                    // User input can never tokenize to a NUL, exact and prefix
                    // relationships are unchanged, and the frozen keys avoid
                    // Object.prototype. Remove once zbsearch 4.0.6 can be used.
                    const tokenize = zbsearch.tokenizer.tokenize
                    zbsearch.tokenizer.tokenize = (
                        raw,
                        language,
                        prop,
                        withCache,
                    ) =>
                        tokenize(raw, language, prop, withCache).map(
                            guardInheritedObjectToken,
                        )
                },
            },
        ],
    })
    // Resolve once the index exists, and surface a failed build as this
    // build's rejection instead of an unhandled one.
    await server.search("", { limit: 1 })
    return server
}
