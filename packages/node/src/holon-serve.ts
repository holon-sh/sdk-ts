#!/usr/bin/env node
import { load, serve } from "./serve.js";

const [entry, ...rest] = process.argv.slice(2);
if (!entry || rest.length) {
  console.error("Usage: holon-serve <entry>");
  process.exit(2);
}
process.on("unhandledRejection", error => console.error(error)); // which would end the calls of every other caller
await serve(await load(entry));
