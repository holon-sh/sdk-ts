import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { load } from "holon-sh/serve";
import { derive, deriveAll, MissingTypeScript } from "holon-sh/signatures";
import { testApp } from "holon-sh/testing";
import { temporary } from "./helpers.ts";

const compilerOptions = { target: "es2024", lib: ["es2024"], module: "nodenext", types: ["node"], noEmit: true, allowImportingTsExtensions: true };

function project(t: TestContext, files: Record<string, string | object>): string {
  const root = temporary(t);
  symlinkSync(join(import.meta.dirname, "../node_modules"), join(root, "node_modules"));
  for (const [name, content] of Object.entries({ "package.json": { type: "module" }, "tsconfig.json": { compilerOptions }, ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

const imports = `
import { App, type Confirmed, type Context, type ExclusiveMaximum, type ExclusiveMinimum, type Format, type Integer, type Json, type Maximum, type MaxItems, type MaxLength, type Minimum, type MinItems, type MinLength, type Pattern } from "holon-sh/app";
import type { Caller, Principal } from "holon-sh/context";
`;
const made = `new App({ name: "com.example/app", version: "0.1.0", description: "An app" })`;

const sent = (properties: object, required = Object.keys(properties)) => ({ type: "object", properties, ...(required.length && { required }) });
const object = (properties: object, required?: string[]) => ({ ...sent(properties, required), additionalProperties: false });

test("derive reads the functions that a file declares, with every constraint and named type", t => {
  const root = project(t, {
    "app.ts": `import { App } from "holon-sh/app";\nexport const app = ${made};\nexport const { fn } = app;\n`,
    "tools.ts": `
import type { Caller } from "holon-sh/context";
import { app, fn } from "./app.ts";
interface Row { flags: Record<string, boolean> }
/** Say when the app was last restarted. */
export const restarted = app.fn.read(async (): Promise<{ at: Date | null; by: Pick<Caller, "app">; row: Row }> => ({ at: null, by: { app: "web" }, row: { flags: {} } }));
const timed = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => run(...args);
const rename = ({ id }: { id: string & { readonly __brand: "RowId" } }): void => {};
/** Rename a row. */
export const renaming = app.fn.write(timed(rename));
type Handler = (input: { id: string }) => void;
/** Remove a row. */
const remove: Handler = () => {};
const removing = fn.write(remove);
function wipe(input?: { all: boolean }): void {}
/** Wipe every row. */
export const wiping = app.fn.destructive(wipe, { confirm: false }), /** Say hello. */ hello = app.fn.read(timed((): string => "hello"));
`,
    "server.ts": `${imports}
import "./tools.ts";
import { app } from "./app.ts";
interface Row { count: number & Integer }
interface Group { all: Filter[] }
type Filter = Group | { not: Filter };
namespace Elsewhere { export interface Row { tag: string } }

/** File rows. */
function file(input: {
  tags: (string & MinLength<2> & MinLength<3> & MaxLength<9>)[] & MinItems<1> & MaxItems<5>; /** On the line above. */
  code: string & Pattern<"^a"> & Pattern<"z$">;
  /**
   * How loud,
   * if at all.
   */
  level?: "low" | "high" | 3 | null;
  /** Apart. */

  loud: boolean | null;
  size: ("l" | "s") & MaxLength<1>;
  share: number & ExclusiveMinimum<0> & ExclusiveMaximum<1>;
  extra: Json;
  labels: { [name: string]: string; id?: never };
  nothing: Record<string, never>;
  first: Row;
  where: Filter;
  second: Row | Elsewhere.Row;
}, ctx?: Readonly<Context>): { id: string; error?: never } | { error: string; id?: never } { return { id: "1" }; }
const filing = app.fn.write(file);
/** Say goodbye. */
const goodbye = ${made}.fn.read((): string & MaxLength<80> => "goodbye");
export default app;
`,
  });
  assert.deepEqual(Object.entries(derive(join(root, "tools.ts"))), Object.entries({
    restarted: {
      description: "Say when the app was last restarted.",
      outputSchema: { ...sent({ at: { anyOf: [{ type: "null" }, { type: "string", format: "date-time" }] }, by: sent({ app: { type: "string" } }), row: { $ref: "#/$defs/Row" } }), $defs: { Row: sent({ flags: { type: "object", properties: {}, additionalProperties: { type: "boolean" } } }) } },
    },
    renaming: { description: "Rename a row.", inputSchema: object({ id: { type: "string" } }) },
    removing: { description: "Remove a row.", inputSchema: object({ id: { type: "string" } }) },
    wiping: { description: "Wipe every row.", inputSchema: object({ all: { type: "boolean" } }) },
    hello: { description: "Say hello.", text: true },
  }));
  assert.deepEqual(derive(join(root, "app.ts")), {});
  const row = object({ count: { type: "integer" } });
  const filter = { anyOf: [{ $ref: "#/$defs/Group" }, { $ref: "#/$defs/__1" }] };
  assert.deepEqual(derive(join(root, "server.ts")), {
    filing: {
      description: "File rows.",
      inputSchema: {
        ...object({
          tags: { type: "array", items: { type: "string", minLength: 3, maxLength: 9 }, minItems: 1, maxItems: 5 },
          code: { type: "string", allOf: [{ pattern: "^a" }, { pattern: "z$" }] },
          level: { description: "How loud,\nif at all.", anyOf: [{ enum: ["high", "low", 3] }, { type: "null" }] },
          loud: { anyOf: [{ type: "boolean" }, { type: "null" }] },
          size: { type: "string", enum: ["l", "s"] },
          share: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
          extra: {},
          labels: { type: "object", properties: { id: { not: {} } }, additionalProperties: { type: "string" } },
          nothing: object({}),
          first: { $ref: "#/$defs/Row" },
          where: filter,
          second: { anyOf: [{ $ref: "#/$defs/Row" }, object({ tag: { type: "string" } })] },
        }, ["tags", "code", "loud", "size", "share", "extra", "labels", "nothing", "first", "where", "second"]),
        $defs: { Row: row, Group: object({ all: { type: "array", items: filter } }), __1: object({ not: filter }) },
      },
      outputSchema: { type: "object", anyOf: [sent({ id: { type: "string" } }), sent({ error: { type: "string" } })] },
    },
    goodbye: { description: "Say goodbye.", text: true },
  });
});

const noInput = "a caller cannot say who it is in an argument; take Context as the last parameter";
const notOne = "takes one function of (input: { ... }, ctx: Context), with both types written";
const misplaced = "a function is named by its const, so write it at the top level of the file as export const name = app.fn.read(...)";

const refusals: [declared: string, ...why: string[]][] = [
  ["(input: { a: string & Minimum<1> }): void => {}", "input.a: minimum only applies to number"],
  ["(input: { a: number & Minimum<10> & Maximum<5> }): void => {}", "input.a: unsatisfiable bounds: at least 10 and at most 5"],
  ['(input: { a: string & Pattern<"["> }): void => {}', "input.a: Invalid regular expression"],
  ['(input: { a: string & Format<"email"> & Format<"uuid"> }): void => {}', "input.a: conflicting string formats: email, uuid"],
  ["(input: { a: string & MaxLength<typeof limits.title> }): void => {}", "input.a: maxLength needs a literal type"],
  ["(input: { a: z.infer<typeof Invite> }): void => {}", "input.a: comes from a schema"],
  ["(input: { a: any; b: unknown; c: {} }): void => {}", "input.a: any says nothing", "input.b: unknown says nothing", "input.c: {} allows anything"],
  ["(input: { a: Status; b: `x-${string}` }): void => {}", "input.a: a TypeScript enum does not run", "input.b: template literal type is not checked"],
  ["(input: { a: [string]; b: bigint; c: () => void }): void => {}", "input.a: tuple is not supported", "input.b: bigint has no JSON Schema", "input.c: function is not JSON"],
  ["(input: { a: Date; b: Record<number, string> }): void => {}", "input.a: Date has methods", "input.b: index signature keys must be string"],
  ["(input: { a: string | undefined }): void => {}", "input.a: undefined is not JSON"],
  ["(input: { __proto__: string; [tag]: string; a: { b: string } & MinItems<1> }): void => {}", "input.__proto__: only a plain public property", "input.__@tag", "input.a.~holon.constraints: only a plain public property"],
  ["(input: string[]): void => {}", "input: must be an object"],
  ["(input: any): void => {}", "input: any says nothing"],
  ["(input: Caller): void => {}", `input: ${noInput}`],
  ['({ caller }: Pick<Context, "caller">): void => {}', `input: ${noInput}`],
  ["(input: { a: Record<string, (Principal | null)[]>; b: Caller & { c: string }; d?: Readonly<Partial<Caller>>; e: Named }): void => {}", `input.a[key][]: ${noInput}`, `input.b: ${noInput}`, `input.d: ${noInput}`, `input.e: ${noInput}`],
  ["(input: Context, ctx: Context): void => {}", `input: ${noInput}`],
  ["(): { user: User } => ({ user: new User() })", "result.user.key: only a plain public property", "result.user.hash: only a plain public property", "result.user.#salt: only a plain public property", "result.user.salt: only a plain public property", "result.user.name: only a plain public property"],
  ["() => ({ hash: '' })", "result: write an explicit return type"],
  ["(): { a: string } | undefined => undefined", "result: cannot be undefined"],
  ["(): any => ''", "result: any says nothing"],
  ["(): string[] => []", "result: must be an object"],
];

test("derive refuses, by place, everything that it cannot describe", t => {
  const root = project(t, {
    "app.ts": `${imports}export const app = ${made};\n`,
    "tools.ts": `import { app } from "./app.ts";
/** Change a row. */
export const change = app.fn.write((): void => {});
/** Change it again. */
export const again = app.fn.write((): void => {});
/** Change one by another name. */
export const peek = app.fn.read((): void => {
  for (const each of [change, again]) each();
  change();
});
`,
    "misplaced.ts": `import { app } from "./app.ts";
const run = (): void => {};
function declare() { return app.fn.read(run); }
if (run) { const inside = app.fn.read(run); }
for (const each of [run]) app.fn.read(each);
for (const held = app.fn.read(run); ; ) break;
const listed = { run: app.fn.read(run) };
const wrapped = Object.freeze(app.fn.read(run));
const chosen = run ? app.fn.read(run) : undefined;
let changing = app.fn.read(run);
const { length } = app.fn.read(run);
app.fn.read(run);
namespace Inner { export const inner = app.fn.read(run); }
export default app.fn.read(run);
`,
    "endless.ts": `import { app } from "./app.ts";
interface Nest<T> { next?: Nest<T[]> }
/** Never end. */
export const endless = app.fn.read((input: Nest<string>): void => {});
`,
    "server.ts": `${imports}
import { app } from "./app.ts";
import { z } from "zod";
enum Status { Open = "open" }
const limits = { title: 80 };
const Invite = z.object({ email: z.email() });
declare const tag: unique symbol;
interface Named extends Caller { name: string }
class User { constructor(private key = "") {} private hash = ""; #salt = ""; protected salt = ""; get name(): string { return this.#salt; } }
/** Take part of the context. */
const second = app.fn.read((input: { a: string }, { signal }: Pick<Context, "signal">): void => {});
/** Take too much. */
const third = app.fn.read((input: { a: string }, ctx: Context, more: string): void => {});
// A comment that is not for callers.
const undocumented = app.fn.read((): void => {});
/** Have a name that no tool can have. */
const $price = app.fn.read((): void => {});
/** Be a promise. */
const then = app.fn.read((): void => {});
${refusals.map(([declared], index) => `/** Refused. */\nconst r${index} = app.fn.read(${declared});`).join("\n")}
`,
  });
  assert.throws(() => derive(join(root, "endless.ts")), /endless\.ts:4: endless input: a type in it nests without end; use Json/);
  for (const [file, expected] of [
    ["tools.ts", [
      `${join(root, "tools.ts")}:8: peek is declared read and called each, which is declared write`,
      `${join(root, "tools.ts")}:9: peek is declared read and called change, which is declared write`,
    ]],
    ["misplaced.ts", Array.from({ length: 12 }, (_, index) => `${join(root, "misplaced.ts")}:${index + 3}: ${misplaced}`)],
    ["server.ts", [
      "14: second: second parameter must be Context or Confirmed<T>",
      `16: third: app.fn.read ${notOne}`,
      "18: undocumented: needs a doc comment",
      "20: $price: is not a name a function can have",
      "22: then: is not a name a function can have",
      ...refusals.flatMap(([, ...why], index) => why.map(line => `${24 + 2 * index}: r${index} ${line}`)),
    ].map(line => `${join(root, "server.ts")}:${line}`)],
  ] as const) {
    assert.throws(() => derive(join(root, file)), ({ message }: Error) => {
      const lines = message.split("\n  ").slice(1);
      assert.deepEqual(lines.map((line, index) => (line.startsWith(expected[index]!) ? expected[index] : line)), expected);
      return true;
    });
  }
});

test("an app starts from its frozen signatures, which are those of every project its tsconfig refers to", async t => {
  const strict = { compilerOptions, include: ["server.ts"] };
  const root = project(t, {
    "tsconfig.json": `{\n  // A solution has no files of its own.\n  "files": [],\n  "references": [{ "path": "./tsconfig.server.json" }, { "path": "./web" }],\n}\n`,
    "tsconfig.server.json": { ...strict, compilerOptions: { ...compilerOptions, strict: false } },
    "web/tsconfig.json": { compilerOptions: { ...compilerOptions, strict: false }, include: ["*.ts"] },
    "web/main.ts": `import type { Integer } from "holon-sh/app";\nexport type { default } from "../server.ts";\nexport type Cents = number & Integer;\n`,
    "app.ts": `import { App } from "holon-sh/app";\nexport const app = ${made};\n`,
    "server.ts": `import "./tools/echo.ts";
import { app } from "./app.ts";
import type { Cents } from "./web/main.ts";
/** Say hello. */
export const hello = app.fn.read((input: { cents: Cents }): string => "hello");
export default app;
`,
    "tools/echo.ts": `import { app } from "../app.ts";
/** Echo text. */
export const echo = app.fn.read(({ text }: { text: string }): string => text);
/** Shout text. */
export const shout = app.fn.read(({ text }: { text: string }): string => text.toUpperCase());
`,
    "stray.ts": `import { App } from "holon-sh/app";\nconst app = ${made};\n/** Be alone. */\nexport const alone = app.fn.read((): void => {});\n`,
  });
  cpSync(join(import.meta.dirname, "../packages/node"), join(root, "web/node_modules/holon-sh"), { recursive: true, filter: path => !/node_modules$|src$/.test(path) || path.endsWith("holon-sh") });
  const server = join(root, "server.ts");
  assert.throws(() => derive(server), /strict or strictNullChecks is required in .*tsconfig\.server\.json/);
  writeFileSync(join(root, "tsconfig.server.json"), JSON.stringify(strict));
  await assert.rejects(load(join(root, "stray.ts")), /stray\.ts is not among the TypeScript files of .*tsconfig\.json/);
  const bundle = deriveAll(root);
  const text = object({ text: { type: "string" } });
  assert.deepEqual(bundle.files, {
    "server.ts": { hello: { description: "Say hello.", inputSchema: object({ cents: { type: "integer" } }), text: true } },
    "tools/echo.ts": { echo: { description: "Echo text.", inputSchema: text, text: true }, shout: { description: "Shout text.", inputSchema: text, text: true } },
  });
  assert.deepEqual(deriveAll(join(root, "tools")).files, { "echo.ts": bundle.files["tools/echo.ts"], "../server.ts": bundle.files["server.ts"] });
  writeFileSync(join(root, "server.json"), JSON.stringify({ name: "com.example/orders", $schema: "https://example.com" }));
  assert.deepEqual(deriveAll(root), { ...bundle, servers: { "app.ts": { name: "com.example/orders" } } });
  mkdirSync(join(root, ".holon"));
  writeFileSync(join(root, ".holon/signatures.json"), JSON.stringify(bundle));
  rmSync(join(root, "tsconfig.json"));
  assert.throws(() => deriveAll(root), /needs a tsconfig\.json in /);
  const { default: app } = await load(server);
  const client = await testApp(app);
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map(({ name, description }) => [name, description]), [["echo", "Echo text."], ["shout", "Shout text."], ["hello", "Say hello."]]);
  writeFileSync(join(root, "tools/echo.ts"), readFileSync(join(root, "tools/echo.ts"), "utf8").replace("const echo", "const repeat"));
  await assert.rejects(import(`${pathToFileURL(join(root, "tools/echo.ts"))}?changed`), /needs a tsconfig\.json in /);
});

test("a function that its app cannot run is refused at its line", async t => {
  const cases: [declared: string, why: RegExp][] = [
    ["it = app.fn.destructive((_: Confirmed): void => {}, { confirm: false })", /it: a confirm callback and a Confirmed<T> parameter go together/],
    ['it = app.fn.destructive((): void => {}, { confirm: () => "Sure?" })', /it: a confirm callback and a Confirmed<T> parameter go together/],
    ["it = app.fn.destructive((): void => {})", /it is destructive: give it a confirm callback/],
    ['it = app.fn.write((): void => {}, { confrim: () => "Sure?" })', /it: app\.fn\.write has no option confrim/],
    ["it = app.fn.read((): void => {}, { page: true })", /it uses page, but its app has none/],
    ["it = app.fn.read((input: any): void => {})", /it input: any says nothing/],
    ["it = app.fn.read(before)", /it: before is already declared/],
    ["it = app.fn.read.call(app, (): void => {}), /** Be next. */ next = app.fn.read((): void => {})", /declares a function that was not read from its types/],
    ["shared = app.fn.read((): void => {})", /Tool shared is already registered/],
    ["raw = app.fn.read((): void => {})", /Tool raw is already registered/],
  ];
  const root = project(t, {
    "app.ts": `import { App } from "holon-sh/app";
export const app = new App({ name: "a", version: "1", description: "An app", setup: server => void server.registerTool("raw", {}, () => ({ content: [] })) });
/** Be shared. */
export const shared = app.fn.read((): void => {});
`,
    ...Object.fromEntries(cases.map(([declared], index) => [`case${index}.ts`, `import type { Confirmed } from "holon-sh/app";
import { app, shared as before } from "./app.ts";
/** Be refused. */
export const ${declared};
`])),
  });
  for (const [index, [declared, why]] of cases.entries()) {
    await assert.rejects(import(pathToFileURL(join(root, `case${index}.ts`)).href), ({ message, stack }: Error) => {
      assert.match(message, why, declared);
      assert.match(stack!, new RegExp(`case${index}\\.ts:4:`), declared);
      return true;
    });
  }
});

test("a file that is evaluated again declares what it says then", async t => {
  const declare = (names: string[]) => `import { App } from "holon-sh/app";\n${names.map(name => `/** Be ${name}. */\nexport const ${name} = ${made}.fn.read((): string => "${name}");`).join("\n")}\n`;
  const root = project(t, { "server.ts": declare(["one", "two", "three"]) });
  for (const [version, names] of [["one", "two", "three"], ["one", "two", "three"], ["three", "one"], ["zero", "one", "two", "three"]].entries()) {
    writeFileSync(join(root, "server.ts"), declare(names));
    const functions: Record<string, () => string> = await import(`${pathToFileURL(join(root, "server.ts"))}?${version}`);
    assert.deepEqual(Object.values(functions).map(run => [run.name, run()]), names.toSorted().map(name => [name, name]));
  }
});

test("derive says when the app has no TypeScript to read types with", t => {
  assert.throws(() => derive(join(temporary(t), "server.ts")), MissingTypeScript);
});

test("compiled JavaScript apps load frozen signatures with and without TypeScript sources or source maps", async t => {
  const tsc = join(import.meta.dirname, "../node_modules/.bin/tsc");
  const buildCompilerOptions = {
    target: "es2024",
    lib: ["es2024"],
    module: "nodenext",
    types: ["node"],
    strict: true,
    rewriteRelativeImportExtensions: true,
    rootDir: "src",
    outDir: "dist",
  };
  const root = project(t, {
    "tsconfig.json": { compilerOptions: buildCompilerOptions, include: ["src/**/*.ts"] },
    "src/app.ts": `import { App } from "holon-sh/app";\nexport const app = ${made};\n`,
    "src/tools/echo.ts": `import { app } from "../app.ts";
/** Echo text. */
export const echo = app.fn.read(({ text }: { text: string }): string => text);
/** Shout text. */
export const shout = app.fn.read(({ text }: { text: string }): string => text.toUpperCase());
`,
    "src/server.ts": `import "./tools/echo.ts";
import { app } from "./app.ts";
/** Say hello. */
export const hello = app.fn.read((): string => "hello");
export default app;
`,
  });
  const bundle = deriveAll(root);
  mkdirSync(join(root, ".holon"));
  writeFileSync(join(root, ".holon/signatures.json"), JSON.stringify(bundle));
  execFileSync(tsc, ["-p", join(root, "tsconfig.json")]);

  // 1. Compiled dist/server.js without source maps, with src/ still present
  const { default: withSource } = await load(join(root, "dist/server.js"));
  const client1 = await testApp(withSource);
  t.after(() => client1.close());
  assert.deepEqual((await client1.listTools()).tools.map(({ name, description }) => [name, description]), [
    ["echo", "Echo text."],
    ["shout", "Shout text."],
    ["hello", "Say hello."],
  ]);

  // 2. Compiled dist/server.js in a production copy with src/, tsconfig.json, and typescript removed
  const prod = temporary(t);
  mkdirSync(join(prod, "node_modules"), { recursive: true });
  symlinkSync(join(import.meta.dirname, "../packages/node"), join(prod, "node_modules/holon-sh"));
  symlinkSync(join(import.meta.dirname, "../node_modules/@modelcontextprotocol"), join(prod, "node_modules/@modelcontextprotocol"));
  cpSync(join(root, "package.json"), join(prod, "package.json"));
  cpSync(join(root, "dist"), join(prod, "dist"), { recursive: true });
  cpSync(join(root, ".holon"), join(prod, ".holon"), { recursive: true });
  const { default: prodApp } = await load(join(prod, "dist/server.js"));
  const client2 = await testApp(prodApp);
  t.after(() => client2.close());
  assert.deepEqual((await client2.listTools()).tools.map(({ name }) => name), ["echo", "shout", "hello"]);

  // 3. Stale source beside compiled JS fails closed instead of silently binding reordered handlers
  const staleRoot = project(t, {
    "tsconfig.json": { compilerOptions: buildCompilerOptions, include: ["src/**/*.ts"] },
    "src/server.ts": `import { App } from "holon-sh/app";
const app = ${made};
/** First tool. */
export const first = app.fn.read((): string => "first");
/** Second tool. */
export const second = app.fn.read((): string => "second");
export default app;
`,
  });
  mkdirSync(join(staleRoot, ".holon"));
  writeFileSync(join(staleRoot, ".holon/signatures.json"), JSON.stringify(deriveAll(staleRoot)));
  execFileSync(tsc, ["-p", join(staleRoot, "tsconfig.json")]);
  writeFileSync(join(staleRoot, "src/server.ts"), `import { App } from "holon-sh/app";
const app = ${made};
/** Second tool. */
export const second = app.fn.read((): string => "second");
/** First tool. */
export const first = app.fn.read((): string => "first");
export default app;
`);
  await assert.rejects(load(join(staleRoot, "dist/server.js")), /changed since .*signatures\.json was generated; rebuild the app/);

  // 4. Ambiguous suffix guesses without a source map fail closed instead of binding the wrong module
  const ambiguousRoot = project(t, {
    "tsconfig.json": { compilerOptions: buildCompilerOptions, include: ["src/**/*.ts"] },
    "src/server.ts": `import { App } from "holon-sh/app";
const app = ${made};
/** From src. */
export const fromSrc = app.fn.read((): string => "src");
export default app;
`,
  });
  const ambiguousBundle = deriveAll(ambiguousRoot);
  ambiguousBundle.files["server.ts"] = { fromRoot: { description: "From root.", text: true } };
  mkdirSync(join(ambiguousRoot, ".holon"));
  writeFileSync(join(ambiguousRoot, ".holon/signatures.json"), JSON.stringify(ambiguousBundle));
  execFileSync(tsc, ["-p", join(ambiguousRoot, "tsconfig.json")]);
  await assert.rejects(load(join(ambiguousRoot, "dist/server.js")), /matches multiple entries.*emit source maps/);

  // 5. Compiled app whose server.json lived beside src/server.ts reads its frozen identity from .holon/signatures.json
  const manifestRoot = project(t, {
    "tsconfig.json": { compilerOptions: buildCompilerOptions, include: ["src/**/*.ts"] },
    "src/server.json": { name: "com.example/frozen-manifest", version: "1.2.3", description: "Frozen manifest app" },
    "src/app.ts": `import { App } from "holon-sh/app";\nexport const app = new App();\n`,
    "src/server.ts": `import { app } from "./app.ts";
/** Ping. */
export const ping = app.fn.read((): string => "pong");
export default app;
`,
  });
  mkdirSync(join(manifestRoot, ".holon"));
  writeFileSync(join(manifestRoot, ".holon/signatures.json"), JSON.stringify(deriveAll(manifestRoot)));
  execFileSync(tsc, ["-p", join(manifestRoot, "tsconfig.json")]);
  rmSync(join(manifestRoot, "src"), { recursive: true, force: true });
  rmSync(join(manifestRoot, "tsconfig.json"));
  const { default: manifestApp } = await load(join(manifestRoot, "dist/server.js"));
  const client3 = await testApp(manifestApp);
  t.after(() => client3.close());
  assert.deepEqual((await client3.listTools()).tools.map(({ name }) => name), ["ping"]);

  // 5b. Fully configured compiled app skips ambiguous frozen server defaults, and deleted server.json is not resurrected on .ts runs
  const explicitRoot = project(t, {
    "tsconfig.json": { compilerOptions: buildCompilerOptions, include: ["src/**/*.ts"] },
    "src/app.ts": `import { App } from "holon-sh/app";
export const app = new App({ name: "com.example/explicit", version: "1.0.0", description: "Explicit", title: "Explicit", websiteUrl: "https://example.com" });
/** Ping. */
export const ping = app.fn.read((): string => "pong");
export default app;
`,
  });
  const explicitBundle = deriveAll(explicitRoot);
  explicitBundle.servers = { "app.ts": { name: "a" }, "src/app.ts": { name: "b" } };
  mkdirSync(join(explicitRoot, ".holon"));
  writeFileSync(join(explicitRoot, ".holon/signatures.json"), JSON.stringify(explicitBundle));
  execFileSync(tsc, ["-p", join(explicitRoot, "tsconfig.json")]);
  rmSync(join(explicitRoot, "src"), { recursive: true, force: true });
  rmSync(join(explicitRoot, "tsconfig.json"));
  const { default: explicitApp } = await load(join(explicitRoot, "dist/app.js"));
  const client3b = await testApp(explicitApp);
  t.after(() => client3b.close());
  assert.deepEqual((await client3b.listTools()).tools.map(({ name }) => name), ["ping"]);

  const deletedManifestRoot = project(t, {
    "server.json": { name: "com.example/temp", version: "0.1.0", description: "Temp" },
    "server.ts": `import { App } from "holon-sh/app";\nexport default new App({ setup() {} });\n`,
  });
  mkdirSync(join(deletedManifestRoot, ".holon"));
  writeFileSync(join(deletedManifestRoot, ".holon/signatures.json"), JSON.stringify(deriveAll(deletedManifestRoot)));
  rmSync(join(deletedManifestRoot, "server.json"));
  await assert.rejects(load(join(deletedManifestRoot, "server.ts")), /App requires name, version, description/);

  // 6. Custom outDir and rootDir resolved via source map (both with and without --enable-source-maps) after sources are removed
  const mappedRoot = project(t, {
    "tsconfig.json": {
      compilerOptions: { ...buildCompilerOptions, rootDir: "lib", outDir: "build/out", sourceMap: true },
      include: ["lib/**/*.ts"],
    },
    "lib/server.ts": `import { App } from "holon-sh/app";
const app = ${made};
/** Ping via map. */
export const ping = app.fn.read((): string => "pong");
/** Pong via map. */
export const pong = app.fn.read((): string => "ping");
export default app;
`,
  });
  mkdirSync(join(mappedRoot, ".holon"));
  writeFileSync(join(mappedRoot, ".holon/signatures.json"), JSON.stringify(deriveAll(mappedRoot)));
  execFileSync(tsc, ["-p", join(mappedRoot, "tsconfig.json")]);
  rmSync(join(mappedRoot, "lib"), { recursive: true, force: true });
  rmSync(join(mappedRoot, "tsconfig.json"));
  const { default: mappedApp } = await load(join(mappedRoot, "build/out/server.js"));
  const client4 = await testApp(mappedApp);
  t.after(() => client4.close());
  assert.deepEqual((await client4.listTools()).tools.map(({ name }) => name), ["ping", "pong"]);
  execFileSync(process.execPath, [
    "--enable-source-maps",
    "--input-type=module",
    "-e",
    `import assert from "node:assert/strict";
import { load } from ${JSON.stringify(import.meta.resolve("holon-sh/serve"))};
const { default: app } = await load(${JSON.stringify(join(mappedRoot, "build/out/server.js"))});
const server = app.createServer();
await server.close();`,
  ]);
});
