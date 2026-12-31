#!/usr/bin/env node
import { runVibeCli } from "./vibe-cli.ts";

process.exitCode = await runVibeCli(process.argv.slice(2));
