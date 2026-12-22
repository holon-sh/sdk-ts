import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { derive, MissingTypeScript } from "holon-sh/signatures";
import { testApp } from "holon-sh/testing";
import { temporary } from "./helpers.ts";

const modules = join(import.meta.dirname, "../node_modules");
const head = 'import { addFunctions, defineApp, destructive, read, type Context } from "holon-sh/app";\nvoid [addFunctions, destructive, read, {} as Context];\n';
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
    "package.json": '{ "type": "module" }',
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
    derive(join(app(t, server(body)), "server.ts"));
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};
const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: "object", properties, ...(required.length && { required }), additionalProperties: false });

test("a function's signature is its doc comment and its types", t => {
  const derived = derive(join(app(t, {
    ...server(`import { find } from "./orders.ts";
/** Greet someone by name. */
function greet({ name, times = 1 }: { /** Who to greet. */ name: string; times?: number }): { result: string } { return { result: name.repeat(times) }; }
type Order = { id: string; state: "open" | "closed"; note: string | null; paid: boolean | null; tags: string[]; by: Record<string, number>; total: number & { __brand: "Cents" } };
/** List orders. */
const list = read(async (_: Record<string, never>, ctx: Context): Promise<{ orders: Order[] }> => ({ orders: [] }));
/** Says what is open, when anything is. */
const status = (): string | undefined => undefined;
/** The caller's own orders. */
const mine = ({ principal }: Context): { orders: Order[]; asOf: Date } => ({ orders: [], asOf: new Date() });
/** Clears the orders. */
const clear = destructive(async (_: Record<string, never>, ctx: Context): Promise<void> => {}, { confirm: () => "Clear every order?", authorize: (_, { principal }) => principal !== null });
export default defineApp(import.meta, ${info}, { greet, list, status, mine, clear, find, /** Written in place. */ here: (input: { n: 1 | 2 }): { ok: true } => ({ ok: true }) });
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
  }), "server.ts"));
  const order = object({
    id: { type: "string" }, state: { type: "string", enum: ["open", "closed"] }, note: { anyOf: [{ type: "null" }, { type: "string" }] }, paid: { anyOf: [{ type: "boolean" }, { type: "null" }] },
    tags: { type: "array", items: { type: "string" } }, by: { type: "object", properties: {}, additionalProperties: { type: "number" } }, total: { type: "number" },
  });
  assert.deepEqual(derived, {
    greet: { description: "Greet someone by name.", inputSchema: object({ name: { description: "Who to greet.", type: "string" }, times: { type: "number" } }, ["name"]), outputSchema: object({ result: { type: "string" } }) },
    list: { description: "List orders.", inputSchema: object({}), outputSchema: object({ orders: { type: "array", items: order } }) },
    // Text is marked, so that a function typed as returning nothing sends nothing.
    status: { description: "Says what is open, when anything is.", text: true },
    // A function that takes its context alone takes no input, and a date it returns is sent as the text of one.
    mine: { description: "The caller's own orders.", outputSchema: object({ orders: { type: "array", items: order }, asOf: { type: "string", format: "date-time" } }) },
    clear: { description: "Clears the orders.", inputSchema: object({}) },
    find: {
      description: "Find orders.", text: true,
      // A member that may be undefined may be left out, since JSON cannot say undefined.
      inputSchema: object({ country: { description: "Country code.", type: "string", pattern: "^[A-Z]{2}$" }, limit: { description: "How many to return.", type: "integer", minimum: 1, maximum: 100 }, after: { type: "string" } }, ["country"]),
    },
    here: { description: "Written in place.", inputSchema: object({ n: { type: "number", enum: [1, 2] } }), outputSchema: object({ ok: { const: true } }) },
  });
});

test("reading takes a TypeScript that can, and says which the app has", t => {
  const functions = server(`/** F. */\nconst f = (): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`);
  assert.throws(() => derive(join(app(t, functions, "none"), "server.ts")), (error: Error) => error instanceof MissingTypeScript && /needs TypeScript 7\.1 or later/.test(error.message));
  assert.throws(() => derive(join(app(t, functions, "older"), "server.ts")), /needs TypeScript 7\.1 or later among the app's dependencies, and it has 7\.0\.2/);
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
  ] as const) assert.match(refusal(t, `${body}\nexport default defineApp(import.meta, ${info}, { f });\n`), /f: needs a doc comment directly above it/, why);
  // A comment that trails one member is not the next member's.
  assert.match(refusal(t, `/** F. */\nconst f = (input: {\n  path: string; /** The directory. */\n  recursive: boolean;\n}): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`), /f input\.recursive: the doc comment before it trails the line above/);
  // A result is what the function says it returns, not what its body happens to: a row's columns stay the row's.
  assert.match(refusal(t, `const db = { find: (id: string) => ({ id, passwordHash: "x" }) };\n/** Find. */\nconst f = read(({ id }: { id: string }) => db.find(id));\nexport default defineApp(import.meta, ${info}, { f });\n`), /f result: write the type it returns/);
  assert.match(refusal(t, `/** F. */\nconst f = (): { id: string } | undefined => undefined;\nexport default defineApp(import.meta, ${info}, { f });\n`), /f result: may be nothing/);
  // Whatever the function asks first: a function with a check is read as it was written, like any other.
  assert.match(refusal(t, `/** Remove. */\nconst f = destructive(({ id }: { id: string }) => ({ id, row: 1 }), { confirm: () => "Sure?" });\nexport default defineApp(import.meta, ${info}, { f });\n`), /f result: write the type it returns/);
  // Each name has its own comment, and none borrows the one before it.
  const two = derive(join(app(t, server(`/** List the orders. */\nconst list = read((): string => ""),\n  /** Delete every order. */\n  wipe = destructive((): string => "", { confirm: false });\nexport default defineApp(import.meta, ${info}, { list, wipe });\n`)), "server.ts"));
  assert.deepEqual([two.list!.description, two.wipe!.description], ["List the orders.", "Delete every order."]);
  // What follows an at sign is text unless it is a constraint, and its lines are kept.
  const prose = derive(join(app(t, server(`/**\n * Assign a ticket. Give the handle with its @sign, never an email.\n *\n * Run \`npm i @scope/pkg\` first.\n */\nconst f = (): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`)), "server.ts"));
  assert.equal(prose.f!.description, "Assign a ticket. Give the handle with its @sign, never an email.\n\nRun `npm i @scope/pkg` first.");
  // A constraint is kept where it is written: on a type's own name, and on the half of a member that is not null.
  const kept = derive(join(app(t, server(`/**\n * @integer\n * @minimum 0\n */\ntype Cents = number;\n/** F. */\nconst f = (input: { amount: Cents; /** A note. @maxLength 5 */ note: string | null }): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`)), "server.ts"));
  assert.deepEqual((kept.f!.inputSchema as { properties: unknown }).properties, { amount: { type: "integer", minimum: 0 }, note: { description: "A note.", anyOf: [{ type: "null" }, { type: "string", maxLength: 5 }] } });
  // A constraint that cannot be kept is refused, not dropped.
  const misspelt = refusal(t, `/** F. */\nconst f = (input: {\n  /**\n   * M.\n   * @min 1\n   */\n  m: number;\n  /** E. @format emial */ e: string; /** L. @minLength -3 */ l: string }): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`);
  for (const line of [/f input\.m: @min is not a tag this reads: the constraints are @minimum/, /f input\.e: @format takes one of date-time, .*, not "emial"/, /f input\.l: @minLength takes a whole number that is not negative, not -3/]) assert.match(misspelt, line);
  // And each refusal says where the function is written.
  assert.match(misspelt, /^ {2}server\.ts:4 f input\.m: /m);
  const constraints = refusal(t, `/** F. */\nconst f = (input: { /** N. @minimum one */ n: number; /** M. @maxLength 3 */ m: number | null; /** D. @default 5 */ d?: number; /** P. @pattern ( */ p: string; /** S. @minimum 1 */ s: string }): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`);
  for (const line of [/f input\.n: @minimum takes a number, not "one"/, /f input\.m: @maxLength applies to a string, and this is not one/, /f input\.d: @default is not supported/, /f input\.p: @pattern "\(" is not a regular expression/, /f input\.s: @minimum applies to a number, and this is string/]) assert.match(constraints, line);
});

test("a type JSON Schema cannot state is refused by name", t => {
  const shapes = refusal(t, `type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
interface Page<T> { items: T[]; grouped?: Page<{ key: string; of: T }> }
class Row { #secret = 1; constructor(public id: string) {} get formatted() { return this.id; } }
declare const brand: unique symbol;
/** F. */
const f = (input: { any: any; unknown: unknown; json: Json; page: Page<string>; row: Row; branded: { id: string } & { [brand]: "Order" }; empty: {}; template: \`ord_\${string}\`; holes: (string | undefined)[]; two: { [k: \`x\${string}\`]: string; [n: number]: any }; numbered: Record<number, string>; when: Date; lookup: Map<string, string>; pair: [string, number]; run: () => void }): unknown => input;
export default defineApp(import.meta, ${info}, { f });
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
  // What Holon tells a function is never something a caller may send, however the parameter is spelt.
  assert.match(refusal(t, `/** F. */\nconst f = ({ caller }: Pick<Context, "caller">): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`), /f input: caller is what Holon tells a function, which no caller may send; take the whole Context/);
  assert.match(refusal(t, `/** F. */\nconst f = (name: string): string => name;\nexport default defineApp(import.meta, ${info}, { f });\n`), /f input: a function takes one object of named arguments/);
  // Without strict null checks every type also allows null, so no schema read from one would be true.
  const loose = app(t, { ...server(`/** F. */\nconst f = (): string => "";\nexport default defineApp(import.meta, ${info}, { f });\n`), "tsconfig.json": '{ "compilerOptions": { "strict": false, "module": "nodenext", "noEmit": true }, "include": ["**/*.ts"] }' });
  assert.throws(() => derive(join(loose, "server.ts")), /needs strict or strictNullChecks in tsconfig\.json/);
});

test("the functions an app offers are the ones written where it is defined", t => {
  const declared = `/** Show. */\nconst show = (): string => "";\n/** Purge. */\nlet purge = (): string => "";\nconst key = "computed", more = { show };\n`;
  const surface = refusal(t, `${declared}export default defineApp(import.meta, ${info}, { show: process.env.READONLY ? show : purge, purge, [key]: show, ...more });\n`);
  for (const line of [/show: is listed as an expression/, /purge: is declared with let or var/, /a function's name is written out, not computed/, /list each function by name, without spreads or methods/]) assert.match(surface, line);
  // A list kept in a constant could be changed between where it is read and where it is used.
  assert.match(refusal(t, `${declared}const functions = { show };\nexport default defineApp(import.meta, ${info}, functions);\n`), /list the functions in the call itself/);
  assert.match(refusal(t, `export default defineApp;\n`), /imports defineApp or addFunctions and calls neither/);
  // One name is one function, however many calls the file makes.
  assert.match(refusal(t, `/** Search the catalog. */\nconst search = (): string => "";\n/** Search every account. */\nconst all = (): string => "";\nexport const add = (server: never) => addFunctions(import.meta, server, { search: all });\nexport default defineApp(import.meta, ${info}, { search });\n`), /search: names two different functions/);
  // A member of an object may hold another function by the time it runs; what a module exports cannot be given another.
  assert.match(refusal(t, `const api = { /** Show. */ show: (): string => "" };\napi.show = () => "purged";\nexport default defineApp(import.meta, ${info}, { swapped: api.show });\n`), /swapped: is a member of an object, which may hold another function by the time it runs/);
  const modules = app(t, { "tools.ts": '/** Show. */\nexport const show = (): string => "";\n', "server.ts": `import * as holon from "holon-sh/app";\nimport * as tools from "./tools.ts";\nimport { defineApp as define } from "holon-sh/app";\n/** Hide. */\nconst hide = (): string => "";\nexport const other = holon.defineApp(import.meta, ${info}, { hide });\nexport default define(import.meta, ${info}, { show: tools.show });\n` });
  assert.deepEqual(Object.keys(derive(join(modules, "server.ts"))).sort(), ["hide", "show"]);
  // Only the file that calls is read: what another file offers, or gets wrong, is that file's.
  const beside = app(t, { ...server(`/** Show. */\nconst show = (): string => "";\nexport default defineApp(import.meta, ${info}, { show });\n`), "fixture.ts": `${head}const boom = () => ({});\nexport default defineApp(import.meta, ${info}, { boom });\n` });
  assert.deepEqual(Object.keys(derive(join(beside, "server.ts"))), ["show"]);
  // And it imports the two from the SDK itself, which is how a call of them is known.
  assert.throws(() => derive(join(app(t, { "server.ts": 'const defineApp = (...given: unknown[]) => given;\nexport default defineApp(import.meta, {}, {});\n' }), "server.ts")), /server\.ts: import defineApp or addFunctions from "holon-sh\/app" in the file that calls it/);
});

test("an app runs with the signatures its source has now", async t => {
  const body = (extra = "") => server(`/** Greet. */\nconst greet = (input: { name: string${extra} }): string => input.name;\nexport default defineApp(import.meta, ${info.replace(" }", ', description: "Orders" }')}, { greet });\n`);
  const root = app(t, body());
  const tools = async (version: string) => {
    const tested = await testApp(((await import(`${pathToFileURL(join(root, "server.ts")).href}?${version}`)) as { default: Parameters<typeof testApp>[0] }).default);
    t.after(() => tested.close());
    return (await tested.callTool({ name: "greet", arguments: { name: "Ada", loud: true } })) as { isError?: boolean; content: { text: string }[] };
  };
  // Nothing is generated and nothing kept: an app reads its functions as it starts, from the file that defines it.
  const before = await tools("first");
  assert.match(before.content[0]!.text, /loud/);
  assert.equal(before.isError, true);
  writeFileSync(join(root, "server.ts"), body("; loud?: boolean")["server.ts"]);
  assert.deepEqual((await tools("second")).content, [{ type: "text", text: "Ada" }]);
  // Without a file to read them from, there is nothing to define an app from.
  const { defineApp } = await import("holon-sh/app");
  assert.throws(() => defineApp({} as ImportMeta, { name: "a", version: "1", description: "A" }, {}), /defineApp takes import\.meta first: the file its functions are written in/);
});
