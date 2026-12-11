#!/usr/bin/env node
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

const binPath = fileURLToPath(import.meta.url)
const binDirectory = dirname(binPath)
const sourceCli = join(binDirectory, "../src/audit/cli.ts")
const compiledCli = join(binDirectory, "../dist/audit/index.js")
const installed = binPath.split(sep).includes("node_modules")
const target = !installed && existsSync(sourceCli) ? sourceCli : compiledCli
const { runMarginCli } = createRequire(import.meta.url)(target)

process.exitCode = await runMarginCli(process.argv.slice(2))
