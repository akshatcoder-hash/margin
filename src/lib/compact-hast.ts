export function compactHastJson(json: string): string {
    const styles = new Map<unknown, number>()
    const tree = JSON.parse(json)
    const original = JSON.stringify(tree)
    const packed = JSON.stringify(tree, (key, value) => {
        if (key !== "style") return value
        const index = styles.get(value) ?? styles.size
        styles.set(value, index)
        return index
    })
    const compact = `${JSON.stringify([...styles.keys()])}\n${packed}`
    return compact.length < original.length ? compact : original
}

export function parseHastJson(json: string): unknown {
    if (!json.startsWith("[")) return JSON.parse(json)
    const newline = json.indexOf("\n")
    const styles = JSON.parse(json.slice(0, newline)) as unknown[]
    return JSON.parse(json.slice(newline + 1), (key, value) =>
        key === "style" && typeof value === "number" ? styles[value] : value,
    )
}
