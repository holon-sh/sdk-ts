import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { load } from "holon-sh/serve";
import { derive, deriveAll, MissingTypeScript } from "holon-sh/signatures";
import { temporary } from "./helpers.ts";

const compilerOptions = { target: "es2024", lib: ["es2024"], module: "nodenext", types: ["node"], strict: true, noEmit: true, allowImportingTsExtensions: true };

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
import { App, fn, type Confirmed, type Context, type ExclusiveMaximum, type ExclusiveMinimum, type Format, type Integer, type Json, type Maximum, type MaxItems, type MaxLength, type Minimum, type MinItems, type MinLength, type Pattern } from "holon-sh/app";
import type { Caller, Principal } from "holon-sh/context";
`;
const about = `name: "com.example/app", version: "0.1.0", description: "An app"`;

const sent = (properties: object, required = Object.keys(properties)) => ({ type: "object", properties, ...(required.length && { required }) });
const object = (properties: object, required?: string[]) => ({ ...sent(properties, required), additionalProperties: false });

test("derive reads functions declared in any way from any file, with every constraint and named type", t => {
  const root = project(t, {
    "tools.ts": `${imports}
export type Note = string;
interface Row { flags: Record<string, boolean> }
/** Say when the app was last restarted. */
export const restarted = fn.read(async (): Promise<{ at: Date | null; by: Pick<Caller, "app">; row: Row }> => ({ at: null, by: { app: "web" }, row: { flags: {} } }));
/** Rename a row. */
const rename = ({ id }: { id: string & { readonly __brand: "RowId" } }): void => {};
export const renaming = fn.write(Object.freeze(rename));
type Handler = (input: { id: string }) => void;
/** Remove a row. */
const remove: Handler = () => {};
export const removing = fn.write(remove);
function wipe(input?: { all: boolean }): void {}
/** Wipe every row. */
export const wiping = fn.destructive(wipe, { confirm: false }), /** Say hello. */ hello = fn.read((): string & MaxLength<80> => "hello");
`,
    "all.ts": `export * from "./tools.ts";\nexport { hello } from "./tools.ts";\n`,
    "server.ts": `${imports}
import * as tools from "./all.ts";
import { removing, wiping } from "./tools.ts";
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

const functions = { ...tools, file: fn.write(file), wiping, again: removing };
export default new App({ ${about}, functions });
`,
  });
  assert.throws(() => derive(join(root, "tools.ts")), /tools\.ts has no new App\(\.\.\.\) from holon-sh\/app/);
  const removing = { description: "Remove a row.", inputSchema: object({ id: { type: "string" } }) };
  const row = object({ count: { type: "integer" } });
  const filter = { anyOf: [{ $ref: "#/$defs/Group" }, { $ref: "#/$defs/__1" }] };
  assert.deepEqual(derive(join(root, "server.ts")), {
    restarted: {
      description: "Say when the app was last restarted.",
      outputSchema: { ...sent({ at: { anyOf: [{ type: "null" }, { type: "string", format: "date-time" }] }, by: sent({ app: { type: "string" } }), row: { $ref: "#/$defs/Row" } }), $defs: { Row: sent({ flags: { type: "object", properties: {}, additionalProperties: { type: "boolean" } } }) } },
    },
    wiping: { description: "Wipe every row.", inputSchema: object({ all: { type: "boolean" } }) },
    again: removing,
    removing,
    hello: { description: "Say hello.", text: true },
    renaming: { description: "Rename a row.", inputSchema: object({ id: { type: "string" } }) },
    file: {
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
  });
});

const noInput = "a caller cannot say who it is in an argument; take Context as the last parameter";
const notDeclared = "must be one function declared with fn.read, fn.write, or fn.destructive that takes (input: { ... }, ctx: Context), with both types written";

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
    "tools.ts": `${imports}export function helper(): string { return ""; }
/** Change a row. */
export const change = fn.write((): void => {});
/** Ask before changing one. */
export const asking = fn.write((_: Confirmed): string => "", { confirm: () => "Change it?" });
/** Change one by another name. */
export const peek = fn.read((): void => {
  for (const each of [change, asking]) each();
  change();
});
`,
    "endless.ts": `${imports}
interface Nest<T> { next?: Nest<T[]> }
new App({ ${about}, functions: { /** Never end. */ endless: fn.read((input: Nest<string>): void => {}) } });
`,
    "record.ts": `${imports}
const functions: ConstructorParameters<typeof App>[0]["functions"] = { /** Do it. */ go: fn.write((): void => {}) };
new App({ ${about}, functions });
`,
    "server.ts": `${imports}
import * as tools from "./tools.ts";
import { z } from "zod";
enum Status { Open = "open" }
const limits = { title: 80 };
const Invite = z.object({ email: z.email() });
declare const tag: unique symbol;
interface Named extends Caller { name: string }
class User { constructor(private key = "") {} private hash = ""; #salt = ""; protected salt = ""; get name(): string { return this.#salt; } }
/** Take part of the context. */
const second = fn.read((input: { a: string }, { signal }: Pick<Context, "signal">): void => {});
/** Take too much. */
const third = fn.read((input: { a: string }, ctx: Context, more: string): void => {});
new App({ ${about}, functions: {
  ...tools, second, third,
  // A comment that is not for callers.
  undocumented: fn.read((): void => {}),
  /** Have a name that no tool can have. */
  "two words": fn.read((): void => {}),
  /** Be a promise. */
  then: fn.read((): void => {}),
  /** Return text. */
  twice: fn.read((): string => ""),
${refusals.map(([declared], index) => `  /** Refused. */\n  r${index}: fn.read(${declared}),`).join("\n")}
} });
new App({ ${about}, functions: { /** Return nothing. */ twice: fn.read((): void => {}) } });
`,
  });
  assert.throws(() => derive(join(root, "endless.ts")), /^Error: endless input(\.next)+: nested too deeply$/);
  assert.throws(() => derive(join(root, "record.ts")), /functions: its type has to name each function/);
  assert.throws(() => derive(join(root, "server.ts")), ({ message }: Error) => {
    const expected = [
      `helper: ${notDeclared}`,
      `${join(root, "tools.ts")}:11: peek is declared read and called each, which is declared write`,
      `${join(root, "tools.ts")}:12: peek is declared read and called change, which is declared write`,
      "second: second parameter must be Context or Confirmed<T>",
      `third: ${notDeclared}`,
      "undocumented: needs a doc comment",
      "two words: is not a name a function can have",
      "then: is not a name a function can have",
      ...refusals.flatMap(([, ...why], index) => why.map(line => `r${index} ${line}`)),
      "twice: has two signatures in this file",
    ];
    const lines = message.split("\n  ").slice(1);
    assert.deepEqual(lines.map((line, index) => (line.startsWith(expected[index]!) ? expected[index] : line)), expected);
    return true;
  });
});

test("an app starts from its frozen signatures, which are those of every project its tsconfig refers to", async t => {
  const strict = { compilerOptions, include: ["server.ts"] };
  const root = project(t, {
    "tsconfig.json": `{\n  // A solution has no files of its own.\n  "files": [],\n  "references": [{ "path": "./tsconfig.server.json" }, { "path": "./web" }],\n}\n`,
    "tsconfig.server.json": { ...strict, compilerOptions: { ...compilerOptions, strict: false } },
    "web/tsconfig.json": { compilerOptions: { ...compilerOptions, strict: false }, include: ["*.ts"] },
    "web/main.ts": `export type { default } from "../server.ts";\n`,
    "server.ts": `${imports}
/** Echo text. */
const echo = fn.read(({ text }: { text: string }): string => text);
export default new App({ ${about}, page: new URL("./dist/", import.meta.url), functions: { echo } });
`,
    "stray.ts": `import { App } from "holon-sh/app";\nexport default new App({ ${about}, functions: {} });\n`,
  });
  const server = join(root, "server.ts");
  assert.throws(() => derive(server), /strict or strictNullChecks is required in .*tsconfig\.server\.json/);
  writeFileSync(join(root, "tsconfig.server.json"), JSON.stringify(strict));
  assert.throws(() => derive(join(root, "stray.ts")), /stray\.ts is not among the files of .*tsconfig\.json/);
  const bundle = deriveAll(root);
  assert.deepEqual(bundle, {
    version: 1,
    files: { "server.ts": { echo: { description: "Echo text.", inputSchema: object({ text: { type: "string" } }), text: true } } },
  });

  mkdirSync(join(root, ".holon"));
  writeFileSync(join(root, ".holon/signatures.json"), JSON.stringify(bundle));
  rmSync(join(root, "tsconfig.json"));
  assert.throws(() => derive(server), /tsconfig\.json is not a TypeScript project/);
  await load(join(root, "stray.ts"));
  assert.equal((await load(server)).default.frontend?.href, pathToFileURL(join(root, "dist/")).href);
});

test("derive says when the app has no TypeScript to read types with", t => {
  assert.throws(() => derive(join(temporary(t), "server.ts")), MissingTypeScript);
});

test("deriveAll captures server.json defaults beside each app module or above src/", t => {
  const manifest = { name: "com.example/orders", version: "1.0.0", description: "Orders", title: "Orders App", websiteUrl: "https://orders.example" };
  const root = project(t, {
    "server.json": manifest,
    "src/server.ts": `${imports}
/** Ping. */
const ping = fn.read((): string => "pong");
export default new App({ functions: { ping } });
`,
  });
  assert.deepEqual(deriveAll(root), {
    version: 1,
    files: { "src/server.ts": { ping: { description: "Ping.", text: true } } },
    servers: { "src/server.ts": manifest },
  });

  writeFileSync(join(root, "server.json"), "[]");
  assert.deepEqual(deriveAll(root), {
    version: 1,
    files: { "src/server.ts": { ping: { description: "Ping.", text: true } } },
  });
});
