/**
 * Small static reader for the object literals Docusaurus uses for config and
 * sidebars. It never evaluates repository code: expressions that are not
 * plain literals are omitted rather than executed.
 */

export type StaticJsObject = { [key: string]: StaticJsValue }
export type StaticJsValue =
    | string
    | number
    | boolean
    | null
    | StaticJsValue[]
    | StaticJsObject

type TokenType = "punct" | "string" | "number" | "identifier"

type Token = {
    type: TokenType
    value: string
    start: number
}

function lex(source: string): Token[] {
    const tokens: Token[] = []
    let index = 0
    while (index < source.length) {
        const char = source[index]
        if (!char) break
        if (/\s/.test(char)) {
            index += 1
            continue
        }
        if (char === "/" && source[index + 1] === "/") {
            const end = source.indexOf("\n", index + 2)
            index = end === -1 ? source.length : end + 1
            continue
        }
        if (char === "/" && source[index + 1] === "*") {
            const end = source.indexOf("*/", index + 2)
            index = end === -1 ? source.length : end + 2
            continue
        }
        if ("{}[](),:".includes(char)) {
            tokens.push({ type: "punct", value: char, start: index })
            index += 1
            continue
        }
        if (char === "'" || char === '"' || char === "`") {
            const quote = char
            const start = index
            index += 1
            let value = ""
            let closed = false
            let interpolated = false
            while (index < source.length) {
                const current = source[index]
                if (current === "\\") {
                    const escaped = source[index + 1]
                    if (escaped === "n") value += "\n"
                    else if (escaped === "r") value += "\r"
                    else if (escaped === "t") value += "\t"
                    else value += escaped ?? ""
                    index += 2
                    continue
                }
                if (
                    quote === "`" &&
                    current === "$" &&
                    source[index + 1] === "{"
                )
                    interpolated = true
                if (current === quote) {
                    closed = true
                    index += 1
                    break
                }
                value += current
                index += 1
            }
            tokens.push({
                type: closed && !interpolated ? "string" : "identifier",
                value,
                start,
            })
            continue
        }
        if (/[-\d]/.test(char)) {
            const match = /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(
                source.slice(index),
            )
            if (match) {
                tokens.push({ type: "number", value: match[0], start: index })
                index += match[0].length
                continue
            }
        }
        if (/[A-Za-z_$]/.test(char)) {
            const match = /^[A-Za-z_$][\w$]*/.exec(source.slice(index))
            if (match) {
                tokens.push({
                    type: "identifier",
                    value: match[0],
                    start: index,
                })
                index += match[0].length
                continue
            }
        }
        // Operators, member-access dots, spread, and every other token belong
        // to expressions this reader intentionally does not evaluate.
        tokens.push({ type: "identifier", value: char, start: index })
        index += 1
    }
    return tokens
}

class Parser {
    private index = 0

    constructor(private readonly tokens: Token[]) {}

    parseObjectLiteral(): StaticJsObject | null {
        const value = this.parseValue()
        return typeof value === "object" &&
            value !== null &&
            !Array.isArray(value)
            ? value
            : null
    }

    private peek(): Token | undefined {
        return this.tokens[this.index]
    }

    private take(): Token | undefined {
        const token = this.tokens[this.index]
        this.index += 1
        return token
    }

    private parseValue(): StaticJsValue | undefined {
        const token = this.take()
        if (!token) return undefined
        if (token.type === "string") return token.value
        if (token.type === "number") {
            const value = Number(token.value)
            return Number.isFinite(value) ? value : undefined
        }
        if (token.type === "identifier") {
            if (token.value === "true") return true
            if (token.value === "false") return false
            if (token.value === "null") return null
            this.consumeExpressionTail()
            return undefined
        }
        if (token.value === "{") return this.parseObject()
        if (token.value === "[") return this.parseArray()
        if (token.value === "(") {
            // Docusaurus examples wrap JSDoc-annotated objects in
            // parentheses: `themeConfig: /** type */ ({ ... })`.
            const value = this.parseValue()
            if (this.peek()?.value === ")") this.take()
            return value
        }
        this.consumeExpressionTail()
        return undefined
    }

    private parseObject(): StaticJsObject {
        const object: StaticJsObject = {}
        while (this.index < this.tokens.length) {
            if (this.peek()?.value === "}") {
                this.take()
                return object
            }
            if (this.peek()?.value === ",") {
                this.take()
                continue
            }
            const key = this.take()
            if (!key || (key.type !== "identifier" && key.type !== "string")) {
                this.consumeExpressionTail()
            } else if (this.peek()?.value === ":") {
                this.take()
                const value = this.parseValue()
                if (value !== undefined) object[key.value] = value
            }
            if (this.peek()?.value === ",") this.take()
        }
        return object
    }

    private parseArray(): StaticJsValue[] {
        const values: StaticJsValue[] = []
        while (this.index < this.tokens.length) {
            if (this.peek()?.value === "]") {
                this.take()
                return values
            }
            if (this.peek()?.value === ",") {
                this.take()
                continue
            }
            const value = this.parseValue()
            if (value !== undefined) values.push(value)
            if (this.peek()?.value === ",") this.take()
        }
        return values
    }

    /** Consume the remainder of one unevaluated expression up to its object or
     * array separator, tracking nested literals/calls so commas inside them do
     * not split the wrong value. */
    private consumeExpressionTail(): void {
        let depth = 0
        while (this.index < this.tokens.length) {
            const token = this.tokens[this.index]
            if (!token) return
            if (
                token.value === "{" ||
                token.value === "[" ||
                token.value === "("
            ) {
                depth += 1
                this.index += 1
                continue
            }
            if (
                token.value === "}" ||
                token.value === "]" ||
                token.value === ")"
            ) {
                if (depth === 0) return
                depth -= 1
                this.index += 1
                continue
            }
            if (token.value === "," && depth === 0) return
            this.index += 1
        }
    }
}

/** Parse the first balanced object literal at or after `start`. */
function parseObjectAt(source: string, start: number): StaticJsObject | null {
    const brace = source.indexOf("{", start)
    if (brace === -1) return null
    return new Parser(lex(source.slice(brace))).parseObjectLiteral()
}

/** Extract the config-shaped object exported by a Docusaurus JS/TS module
 * without executing it. Supports the common `const config = {...}`,
 * `export default {...}`, `export default config`, and `module.exports = {...}`
 * spellings. */
export function readStaticExportedObject(
    source: string,
    variableNames: readonly string[],
): StaticJsObject | null {
    for (const name of variableNames) {
        const declaration = new RegExp(
            `(?:const|let|var)\\s+${name}\\s*(?::[^=;]+)?=`,
            "m",
        ).exec(source)
        if (declaration) {
            const parsed = parseObjectAt(
                source,
                declaration.index + declaration[0].length,
            )
            if (parsed) return parsed
        }
    }

    const direct = /(?:module\.exports|export\s+default)\s*=?\s*/m.exec(source)
    if (direct) {
        const after = source.slice(direct.index + direct[0].length)
        if (/^[A-Za-z_$][\w$]*\s*;?/.test(after)) {
            const identifier = /^([A-Za-z_$][\w$]*)/.exec(after)?.[1]
            if (identifier && !variableNames.includes(identifier))
                return readStaticExportedObject(source, [identifier])
        }
        const parsed = parseObjectAt(source, direct.index + direct[0].length)
        if (parsed) return parsed
    }
    return null
}
