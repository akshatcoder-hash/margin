#!/usr/bin/env node
import { existsSync } from "node:fs"
import { sep } from "node:path"
import { fileURLToPath } from "node:url"

const sourceCli = new URL("../src/audit/cli.ts", import.meta.url)
const compiledCli = new URL("../dist/audit/index.js", import.meta.url)
const installed = fileURLToPath(import.meta.url)
    .split(sep)
    .includes("node_modules")
const target = !installed && existsSync(sourceCli) ? sourceCli : compiledCli
const { runMarginCli } = await import(target)

process.exitCode = await runMarginCli(process.argv.slice(2))
