#!/usr/bin/env node
import { load, serve } from "./serve.js";

process.argv.splice(1, 1);
const entry = process.argv[1];
if (!entry) {
  console.error("Usage: holon-serve <entry> [arguments]");
  process.exit(2);
}
process.on("unhandledRejection", error => console.error(error)); // which would end the calls of every other caller
await serve(await load(entry));
