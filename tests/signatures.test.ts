import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { current, derive, MissingTypeScript } from "holon-sh/signatures";
import { temporary } from "./helpers.ts";

const modules = join(import.meta.dirname, "../node_modules");
const head = 'import { defineApp } from "#holon-sh";\nimport { destructive, read, type Context } from "holon-sh/app";\nvoid [destructive, read, {} as Context];\n';
const info = '{ name: "com.example/orders", version: "0.1.0" }';

// An app's directory, with the SDK and TypeScript as the app's own dependencies: this repository's, an older one that
// cannot read types this way, or none.
function app(t: test.TestContext, files: Record<string, string>, typescript: "current" | "older" | "none" = "current"): string {
  const root = temporary(t);
  mkdirSync(join(root, "node_modules"));
  for (const name of ["holon-sh", "@modelcontextprotocol"]) symlinkSync(join(modules, name), join(root, "node_modules", name));
  if (typescript === "current") symlinkSync(join(modules, "typescript"), join(root, "node_modules/typescript"));
  if (typescript === "older") files = { ...files, "node_modules/typescript/package.json": '{ "name": "typescript", "version": "7.0.2", "exports": { "./package.json": "./package.json" } }' };
  const written = {
    "package.json": '{ "type": "module", "imports": { "#holon-sh": "./generated/holon-sh/index.mjs" } }',
    "tsconfig.json": '{ "compilerOptions": { "strict": true, "module": "nodenext", "target": "es2024", "noEmit": true, "allowImportingTsExtensions": true, "skipLibCheck": true }, "include": ["**/*.ts"] }',
    ...files,
  };
  for (const [path, text] of Object.entries(written)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const server = (body: string) => ({ "server.ts": head + body });
const refusal = (t: test.TestContext, body: string): string => {
  try {
    derive(app(t, server(body)));
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};
const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: "object", properties, ...(required.length && { required }), additionalProperties: false });

test("a function's signature is its doc comment and its types", t => {
  const derived = derive(app(t, {
    ...server(`import { find } from "./orders.ts";
/** Greet someone by name. */
function greet({ name, times = 1 }: { /** Who to greet. */ name: string; times?: number }): { result: string } { return { result: name.repeat(times) }; }
type Order = { id: string; state: "open" | "closed"; note: string | null; paid: boolean | null; tags: string[]; by: Record<string, number>; total: number & { __brand: "Cents" } };
/** List orders. */
const list = read(async (_: Record<string, never>, ctx: Context): Promise<{ orders: Order[] }> => ({ orders: [] }));
/** Says what is open, when anything is. */
const status = (): string | undefined => undefined;
/** Clears the orders. */
const clear = destructive(async (_: Record<string, never>, ctx: Context): Promise<void> => {}, { confirm: () => "Clear every order?", authorize: (_, { principal }) => principal !== null });
export default defineApp(${info}, { greet, list, status, clear, find, /** Written in place. */ here: (input: { n: 1 | 2 }): { ok: true } => ({ ok: true }) });
`),
    "orders.ts": `/** Find orders. */
export const find = (input: {
  /** Country code. @pattern ^[A-Z]{2}$ */ country: string;
  /**
   * How many to return.
   * @integer
   * @minimum 1
   * @maximum 100
   */
  limit?: number;
  after: string | undefined;
}): string => input.country;
`,
  }));
  assert.ok(derived);
  const order = object({
    id: { type: "string" }, state: { enum: ["closed", "open"] }, note: { anyOf: [{ type: "null" }, { type: "string" }] }, paid: { anyOf: [{ type: "boolean" }, { type: "null" }] },
    tags: { type: "array", items: { type: "string" } }, by: { type: "object", properties: {}, additionalProperties: { type: "number" } }, total: { type: "number" },
  });
  assert.deepEqual(derived.signatures, {
    greet: { description: "Greet someone by name.", inputSchema: object({ name: { description: "Who to greet.", type: "string" }, times: { type: "number" } }, ["name"]), outputSchema: object({ result: { type: "string" } }) },
    list: { description: "List orders.", inputSchema: object({}), outputSchema: object({ orders: { type: "array", items: order } }) },
    // Text is marked, so that a function typed as returning nothing sends nothing.
    status: { description: "Says what is open, when anything is.", text: true },
    clear: { description: "Clears the orders.", inputSchema: object({}) },
    find: {
      description: "Find orders.", text: true,
      // A member that may be undefined may be left out, since JSON cannot say undefined.
      inputSchema: object({ country: { description: "Country code.", type: "string", pattern: "^[A-Z]{2}$" }, limit: { description: "How many to return.", type: "integer", minimum: 1, maximum: 100 }, after: { type: "string" } }, ["country"]),
    },
    here: { description: "Written in place.", inputSchema: object({ n: { enum: [1, 2] } }), outputSchema: object({ ok: { const: true } }) },
  });
  // What they were read from is the app's own source, and nothing generated or installed.
  assert.deepEqual(Object.keys(derived.sources).sort(), ["orders.ts", "server.ts"]);
});

test("an app that defines none this way is left alone", t => {
  // A raw MCP SDK app, with or without TypeScript, a comment that mentions the import included.
  const raw = { "server.ts": '// TODO: move to import { defineApp } from "#holon-sh" once it is stable\nimport { McpServer } from "@modelcontextprotocol/server";\nexport default new McpServer({ name: "raw", version: "1" });\n' };
  assert.equal(derive(app(t, raw)), undefined);
  assert.equal(derive(app(t, raw, "none")), undefined);
  assert.equal(derive(app(t, raw, "older")), undefined);
  // An app that does needs a TypeScript that can read it, and is told which it has.
  const functions = server(`/** F. */\nconst f = (): string => "";\nexport default defineApp(${info}, { f });\n`);
  assert.throws(() => derive(app(t, functions, "none")), (error: Error) => error instanceof MissingTypeScript && /needs TypeScript 7\.1 or later/.test(error.message));
  assert.throws(() => derive(app(t, functions, "older")), /needs TypeScript 7\.1 or later among the app's dependencies, and it has 7\.0\.2/);
});

test("nothing a function did not say is said for it", t => {
  // A description is the doc comment on the function's own declaration, directly above it.
  for (const [body, why] of [
    [`const f = (): string => "";`, "no comment"],
    [`// /** Deletes everything. */\nconst f = (): string => "";`, "a comment that is commented out"],
    [`/* paths like src/** and lib/** */\nconst f = (): string => "";`, "a comment that is not a doc comment"],
    [`/** Licence. */\n\nconst f = (): string => "";`, "a comment a blank line away"],
    [`/** @example await f() */\nconst f = (): string => "";`, "tags and no text"],
    [`/** \u200b */\nconst f = (): string => "";`, "text nobody can see"],
    [`/** Never call this directly. */\nconst raw = (): string => "";\nconst f = read(raw);`, "another function's comment"],
    [`/** Every handler. */\ninterface Handler { (): string }\nconst f: Handler = () => "";`, "its type's comment"],
  ] as const) assert.match(refusal(t, `${body}\nexport default defineApp(${info}, { f });\n`), /f: needs a doc comment directly above it/, why);
  // A comment that trails one member is not the next member's.
  assert.match(refusal(t, `/** F. */\nconst f = (input: {\n  path: string; /** The directory. */\n  recursive: boolean;\n}): string => "";\nexport default defineApp(${info}, { f });\n`), /f input\.recursive: the doc comment before it trails the line above/);
  // A result is what the function says it returns, not what its body happens to: a row's columns stay the row's.
  assert.match(refusal(t, `const db = { find: (id: string) => ({ id, passwordHash: "x" }) };\n/** Find. */\nconst f = read(({ id }: { id: string }) => db.find(id));\nexport default defineApp(${info}, { f });\n`), /f result: write the type it returns/);
  assert.match(refusal(t, `/** F. */\nconst f = (): { id: string } | undefined => undefined;\nexport default defineApp(${info}, { f });\n`), /f result: may be nothing/);
  // Whatever the function asks first: a function with a check is read as it was written, like any other.
  assert.match(refusal(t, `/** Remove. */\nconst f = destructive(({ id }: { id: string }) => ({ id, row: 1 }), { confirm: () => "Sure?" });\nexport default defineApp(${info}, { f });\n`), /f result: write the type it returns/);
  // A constraint that cannot be kept is refused, not dropped.
  const constraints = refusal(t, `/** F. */\nconst f = (input: { /** N. @minimum one */ n: number; /** M. @integer */ m: number | null; /** D. @default 5 */ d?: number; /** P. @pattern ( */ p: string; /** S. @minimum 1 */ s: string }): string => "";\nexport default defineApp(${info}, { f });\n`);
  for (const line of [/f input\.n: @minimum takes a number, not "one"/, /f input\.m: @integer applies to a number/, /f input\.d: @default is not supported/, /f input\.p: @pattern "\(" is not a regular expression/, /f input\.s: @minimum applies to a number, and this is string/]) assert.match(constraints, line);
});

test("a type JSON Schema cannot state is refused by name", t => {
  const shapes = refusal(t, `type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
interface Page<T> { items: T[]; grouped?: Page<{ key: string; of: T }> }
class Row { #secret = 1; constructor(public id: string) {} get formatted() { return this.id; } }
declare const brand: unique symbol;
/** F. */
const f = (input: { any: any; unknown: unknown; json: Json; page: Page<string>; row: Row; branded: { id: string } & { [brand]: "Order" }; empty: {}; template: \`ord_\${string}\`; holes: (string | undefined)[]; two: { [k: \`x\${string}\`]: string; [n: number]: any }; numbered: Record<number, string>; when: Date; lookup: Map<string, string>; pair: [string, number]; run: () => void }): unknown => input;
export default defineApp(${info}, { f });
`);
  for (const line of [
    /f input\.any: any says nothing/, /f input\.unknown: unknown says nothing/, /f input\.json\S*: contains itself/, /f input\.page\S+: is nested too deeply/,
    /f input\.row\.#secret: a symbol or private member/, /f input\.row\.formatted: a getter/, /f input\.branded\[symbol\]: a symbol or private member/, /f input\.empty: \{\} allows anything/,
    /f input\.template: a template literal type/, /f input\.holes\[\]: undefined is not JSON/, /f input\.two: more than one index signature/, /f input\.numbered: an index signature whose keys are not plain strings/,
    /f input\.when: Date is not JSON/, /f input\.lookup: Map is not JSON/, /f input\.pair: a tuple/, /f input\.run: a function is not JSON/, /f result: unknown says nothing/,
  ]) assert.match(shapes, line);
  // Each is said once, in a line that names it, and none in the compiler's own words.
  assert.ok(shapes.split("\n").length < 25, shapes);
  assert.doesNotMatch(shapes, /__@|Maximum call stack/);
  assert.match(refusal(t, `/** F. */\nconst f = (ctx: Context): string => "";\nexport default defineApp(${info}, { f });\n`), /f input: a function takes its input first and its context second; with no input, write \(_: Record<string, never>, ctx: Context\)/);
  assert.match(refusal(t, `/** F. */\nconst f = (name: string): string => name;\nexport default defineApp(${info}, { f });\n`), /f input: a function takes one object of named arguments/);
  // Without strict null checks every type also allows null, so no schema read from one would be true.
  const loose = app(t, { ...server(`/** F. */\nconst f = (): string => "";\nexport default defineApp(${info}, { f });\n`), "tsconfig.json": '{ "compilerOptions": { "strict": false, "module": "nodenext", "noEmit": true }, "include": ["**/*.ts"] }' });
  assert.throws(() => derive(loose), /needs strict or strictNullChecks/);
});

test("the functions an app offers are the ones written where it is defined", t => {
  const declared = `/** Show. */\nconst show = (): string => "";\n/** Purge. */\nlet purge = (): string => "";\nconst key = "computed", more = { show };\n`;
  const surface = refusal(t, `${declared}export default defineApp(${info}, { show: process.env.READONLY ? show : purge, purge, [key]: show, ...more });\n`);
  for (const line of [/show: is listed as an expression/, /purge: is declared with let or var/, /a function's name is written out, not computed/, /list each function by name, without spreads or methods/]) assert.match(surface, line);
  // A list kept in a constant could be changed between where it is read and where it is used.
  assert.match(refusal(t, `${declared}const functions = { show };\nexport default defineApp(${info}, functions);\n`), /list the functions in the call itself/);
  assert.match(refusal(t, `export default defineApp;\n`), /imports defineApp or addFunctions and calls neither/);
  // One name is one function, in whichever file it is given.
  const twice = app(t, { ...server(`/** Search the catalog. */\nconst search = (): string => "";\nexport default defineApp(${info}, { search });\n`), "admin.ts": `import { addFunctions } from "#holon-sh";\n/** Search every account. */\nconst search = (): string => "";\nexport const add = (server: never) => addFunctions(server, { search });\n` });
  assert.throws(() => derive(twice), /search: names two different functions/);
  // However the two are imported, and wherever the app is defined.
  const elsewhere = app(t, { "server.ts": 'export { default } from "./app.ts";\n', "app.ts": `import * as holon from "#holon-sh";\nimport { defineApp as define } from "#holon-sh";\n/** Show. */\nconst show = (): string => "";\n/** Hide. */\nconst hide = (): string => "";\nexport const other = holon.defineApp(${info}, { hide });\nexport default define(${info}, { show });\n` });
  assert.deepEqual(Object.keys(derive(elsewhere)!.signatures).sort(), ["hide", "show"]);
});

test("an app runs with the signatures its source has now", t => {
  const body = (extra = "") => server(`/** Greet. */\nconst greet = (input: { name: string${extra} }): string => input.name;\nexport default defineApp(${info}, { greet });\n`);
  const root = app(t, body());
  const at = pathToFileURL(join(root, "generated/holon-sh/functions.mjs")).href;
  const kept = derive(root)!;
  const names = (signatures: typeof kept.signatures) => Object.keys((signatures.greet!.inputSchema as { properties: object }).properties);
  // Kept signatures whose source is unchanged are used as they are, with no TypeScript to be had.
  rmSync(join(root, "node_modules/typescript"));
  assert.equal(current(at, kept), kept.signatures);
  // Once the source changes they are read again, and an app that cannot read them says what to do.
  writeFileSync(join(root, "server.ts"), body("; loud?: boolean")["server.ts"]);
  assert.throws(() => current(at, kept), /source has changed since its functions were last read, and it has no TypeScript 7\.1 to read them again: run holon types generate/);
  symlinkSync(join(modules, "typescript"), join(root, "node_modules/typescript"));
  assert.deepEqual(names(current(at, kept)), ["name", "loud"]);
  // An app that was sent no signatures, as holon dev sends none, reads its own.
  assert.deepEqual(names(current(at, null)), ["name", "loud"]);
});
