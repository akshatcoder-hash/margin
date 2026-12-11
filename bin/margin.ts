#!/usr/bin/env node
import { runMarginCli } from "../src/audit/cli.ts"

process.exitCode = await runMarginCli(process.argv.slice(2))
