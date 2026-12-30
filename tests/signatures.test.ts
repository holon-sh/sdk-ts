import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { load } from "holon-sh/serve";
import { derive, deriveAll, MissingTypeScript } from "holon-sh/signatures";
import { openApp, temporary } from "./helpers.ts";

const compilerOptions = { target: "es2024", lib: ["es2024"], module: "nodenext", types: ["node"], noEmit: true, allowImportingTsExtensions: true };

function writeFiles(root: string, files: Record<string, string | object>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), typeof content === "string" ? content : JSON.stringify(content));
  }
}

function project(t: TestContext, files: Record<string, string | object>): string {
  const root = temporary(t);
  symlinkSync(join(import.meta.dirname, "../node_modules"), join(root, "node_modules"));
  writeFiles(root, { "package.json": { type: "module" }, "tsconfig.json": { compilerOptions }, ...files });
  return root;
}

const imports = `
import { App, type Accept, type Caller, type Context, type ExclusiveMaximum, type ExclusiveMinimum, type File as HolonFile, type Format, type Integer, type Json, type Maximum, type MaxItems, type MaxLength, type MaxSize, type Minimum, type MinItems, type MinLength, type Pattern, type Principal, type TaskId, type TaskState } from "holon-sh";
`;
const made = `new App({ name: "com.example/app", version: "0.1.0", description: "An app" })`;

const sent = (properties: object, required = Object.keys(properties)) => ({ type: "object", properties, ...(required.length && { required }) });
const object = (properties: object, required?: string[]) => ({ ...sent(properties, required), additionalProperties: false });
const value = (result: object) => ({ outputSchema: sent({ result }), value: true });

const taskId = { type: "string", "x-holon-task-id": true };
const asked = {
  export_id: taskId,
  question_id: { type: "string", description: "The ID of the question, from the job's state." },
  question: { type: "string", description: "The question, word for word. A person answers it, not you." },
};
const size = { width: { type: "integer", maximum: 9, description: "How wide." }, unit: { type: "string", enum: ["cm", "in"] } };
const asking = { status: { const: "input_required" }, question: { type: "string", description: "What the person is asked." }, id: { type: "string", description: "Tells this question from every other one of the job." } };
const text = { type: "string" };
const job = sent({
  export_id: taskId,
  store: text,
  state: { anyOf: [
    sent({ status: { const: "working" }, message: text }, ["status"]),
    sent({ status: { const: "completed" } }),
    sent({ status: { const: "failed" }, message: text }),
    sent({ status: { const: "cancelled" } }),
    sent({ ...asking, update: text }, ["status", "question", "id"]),
    sent({ ...asking, url: text }),
  ] },
});

test("derive reads functions, tasks, and events with every constraint, named type, NoInfer unwrapping, union/recursive rows, and aliased declarators", t => {
  const root = project(t, {
    "app.ts": `import { App } from "holon-sh";\nexport const app = ${made};\nexport const { fn, task, event } = app;\nexport const { event: source } = app;\nexport const read = app.fn.read;\n`,
    "aliased.ts": `import { read, source } from "./app.ts";
/** Read via alias. */
export const ping = read((): string => "ok");
/** Stream via alias. */
export const updates = source({ now: () => null, poll: ({ store }: { store: string }, since: string | null): { id: string; store: string }[] => [{ id: since ?? "1", store }] });
`,
    "tools.ts": `
import type { Caller, Format, Integer, Maximum, MaxLength, TaskId, TaskState } from "holon-sh";
import { app, fn, task, event } from "./app.ts";
interface Row { flags: Record<string, boolean> }
interface Tree { id: string; next?: Tree }
type Delta = { id: string; kind: "a" } | { id: number; kind: "b" };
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
export const wiping = app.fn.write(wipe), /** Say hello. */ hello = app.fn.read(timed((): string => "hello"));
interface Export { export_id: TaskId; store: string; state: TaskState }
interface Size { /** How wide. */ width: number & Integer & Maximum<9>; unit?: "cm" | "in" }
/** Look at an export. */
export const get_export = fn.read(({ export_id }: { export_id: TaskId }): Export | null => null);
/** Export rows. */
export const exporting = task(fn.write(async ({ store }: { store: NoInfer<string> }): Promise<Export> => { throw store; }, { destructive: false }), { get: get_export });
/** Approve an export. */
export const approving = exporting.update((_job, { ok }: { ok: boolean }): void => void ok);
/** Say when. */
export const timing = exporting.update((_job, { day }: { /** Which. */ day: (string & Format<"date"> & MaxLength<10>) | null }): void => void day);
/** Measure it. */
export const sizing = exporting.update((_job, { size }: { size: Size | null }): void => void size);
/** Stop an export. */
export const stopping = exporting.cancel((): void => {});
/** Get an export's rows. */
export const collecting = exporting.result(({ store }): { csv: string } => ({ csv: store }));
/** Row added. */
export const added = event({
  now: async ({ store }: { store: string }): Promise<number | null> => store.length,
  poll: async ({ store }, since): Promise<{ id: number; store: string }[]> => [{ id: Number(since ?? 0), store }],
});
/** Union event rows with now omitting input. */
export const changed = event({
  now: () => null,
  poll: ({ store }: { store: string }, since: string | null): Delta[] => [{ id: since ?? store, kind: "a" }],
});
/** Recursive event rows with no input. */
export const walked = event({
  now: () => null,
  poll: (since): Tree[] => [{ id: since ?? "root" }],
});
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
}): { id: string; error?: never } | { error: string; id?: never } { return { id: "1" }; }
const filing = app.fn.write(file);
/** Say goodbye. */
const goodbye = ${made}.fn.read((): \`bye \${number}\` | (string & MaxLength<80>)[] | void => []);
export default app;
`,
  });
  assert.deepEqual(Object.entries(derive(join(root, "tools.ts"))), Object.entries({
    restarted: {
      description: "Say when the app was last restarted.",
      outputSchema: { ...sent({ at: { anyOf: [{ type: "null" }, { type: "string", format: "date-time" }] }, by: sent({ app: { type: "string", description: "The app's name on its installation." } }), row: { $ref: "#/$defs/Row" } }), $defs: { Row: sent({ flags: { type: "object", properties: {}, additionalProperties: { type: "boolean" } } }) } },
    },
    renaming: { description: "Rename a row.", inputSchema: object({ id: { type: "string" } }) },
    removing: { description: "Remove a row.", inputSchema: object({ id: { type: "string" } }) },
    wiping: { description: "Wipe every row.", inputSchema: object({ all: { type: "boolean" } }) },
    hello: { description: "Say hello.", ...value({ type: "string" }) },
    get_export: { description: "Look at an export.", inputSchema: object({ export_id: taskId }), outputSchema: { ...sent({ result: { anyOf: [{ type: "null" }, { $ref: "#/$defs/Export" }] } }), $defs: { Export: job } }, value: true },
    exporting: { description: "Export rows.", inputSchema: object({ store: { type: "string" } }), outputSchema: job },
    approving: { description: "Approve an export.", inputSchema: object({ ...asked, ok: { type: "boolean" } }), ...value({ type: "string" }), answer: { name: "ok", whole: false, form: { type: "object", properties: {} } } },
    timing: { description: "Say when.", inputSchema: object({ ...asked, day: { description: "Which.", anyOf: [{ type: "null" }, { type: "string", format: "date", maxLength: 10 }] } }), ...value({ type: "string" }), answer: { name: "day", whole: false, form: sent({ day: { description: "Which.", type: "string", format: "date", maxLength: 10 } }) } },
    sizing: { description: "Measure it.", inputSchema: { ...object({ ...asked, size: { anyOf: [{ type: "null" }, { $ref: "#/$defs/Size" }] } }), $defs: { Size: object(size, ["width"]) } }, ...value({ type: "string" }), answer: { name: "size", whole: true, form: sent(size, ["width"]) } },
    stopping: { description: "Stop an export.", inputSchema: object({ export_id: taskId }), ...value({ type: "string" }) },
    collecting: { description: "Get an export's rows.", inputSchema: object({ export_id: taskId }), outputSchema: sent({ csv: { type: "string" } }) },
    added: { description: "Row added.", event: true, inputSchema: object({ store: { type: "string" } }), outputSchema: sent({ id: { type: "number" }, store: { type: "string" } }) },
    changed: { description: "Union event rows with now omitting input.", event: true, inputSchema: object({ store: { type: "string" } }), outputSchema: { type: "object", anyOf: [sent({ id: { type: "string" }, kind: { const: "a" } }), sent({ id: { type: "number" }, kind: { const: "b" } })] } },
    walked: { description: "Recursive event rows with no input.", event: true, outputSchema: { type: "object", $ref: "#/$defs/Tree", $defs: { Tree: sent({ id: { type: "string" }, next: { $ref: "#/$defs/Tree" } }, ["id"]) } } },
  }));
  assert.deepEqual(derive(join(root, "aliased.ts")), {
    ping: { description: "Read via alias.", ...value({ type: "string" }) },
    updates: { description: "Stream via alias.", event: true, inputSchema: object({ store: { type: "string" } }), outputSchema: sent({ id: { type: "string" }, store: { type: "string" } }) },
  });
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
    goodbye: { description: "Say goodbye.", outputSchema: sent({ result: { anyOf: [{ type: "array", items: { type: "string", maxLength: 80 } }, { type: "string" }] } }, []), value: true },
  });
});

// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md#file-arguments
const fileArgument = (rules: object) => ({
  "x-mcp-file": rules,
  ...sent({
    id: { type: "string", minLength: 1, maxLength: 128 },
    name: { type: "string" },
    mimeType: { type: "string" },
    size: { type: "integer", minimum: 0 },
    digest: sent({ algorithm: { const: "sha-256" }, value: { type: "string" } }),
    data: { type: "string" },
  }, ["id", "mimeType", "size"]),
});

test("derive recognizes platform File by provenance (global, holon-sh, node:buffer) and treats user interface File as a plain object", t => {
  const root = project(t, {
    "server.ts": `
import { File as NodeFile } from "node:buffer";
import { App, type Accept, type File as HolonFile, type Json, type MaxItems, type MaxSize } from "holon-sh";
type Photo = File & Accept<"image/*" | ".heic"> & MaxSize<20971520>;
type Note = HolonFile & MaxSize<1>;
interface Page { scan: NodeFile & MaxSize<9> & MaxSize<5> }
type Filter = { not: Filter } | { is: string };
const app = ${made};
/** Add photos. */
const add = app.fn.write((input: { photos: Photo[] & MaxItems<3>; /** Shown first. */ cover?: Photo; first: Page; pages: (Page | string)[] & MaxItems<4>; link: Note | { url: string } | Record<string, string> | string[] | null; tagged: { is: "file"; of: Note } | { is: "json"; of: Json }; either: { a?: Note } | { a?: string; b?: Note[] & MaxItems<7> }; where: Filter | Note }): void => {});
/** Export photos. */
const save = app.fn.read(async (): Promise<File> => new File([], "out.bin"));
`,
    "custom.ts": `
import { App } from "holon-sh";
interface File { path: string; bytes: number }
const app = ${made};
/** Describe a path on disk. */
export const stat = app.fn.read(({ file }: { file: File }): File => file);
`,
  });
  const photo = fileArgument({ accept: [".heic", "image/*"], maxSize: 20971520 });
  const note = fileArgument({ maxSize: 1 });
  assert.deepEqual(derive(join(root, "server.ts")), {
    add: {
      description: "Add photos.",
      inputSchema: {
        ...object({
          photos: { type: "array", items: photo, maxItems: 3 },
          cover: { description: "Shown first.", ...photo },
          first: { $ref: "#/$defs/Page" },
          pages: { type: "array", items: { anyOf: [{ type: "string" }, { $ref: "#/$defs/Page" }] }, maxItems: 4 },
          link: { anyOf: [{ type: "null" }, { type: "array", items: { type: "string" } }, { type: "object", properties: {}, additionalProperties: { type: "string" } }, object({ url: { type: "string" } }), note] },
          tagged: { anyOf: [object({ is: { const: "file" }, of: note }), object({ is: { const: "json" }, of: {} })] },
          either: { anyOf: [object({ a: note }, []), object({ a: { type: "string" }, b: { type: "array", items: note, maxItems: 7 } }, [])] },
          where: { anyOf: [{ $ref: "#/$defs/__1" }, object({ is: { type: "string" } }), note] },
        }, ["photos", "first", "pages", "link", "tagged", "either", "where"]),
        $defs: {
          Page: object({ scan: fileArgument({ maxSize: 5 }) }),
          __1: object({ not: { anyOf: [{ $ref: "#/$defs/__1" }, object({ is: { type: "string" } })] } }),
        },
      },
      maxInlineBytes: 83886115,
    },
    save: { description: "Export photos.", file: true },
  });
  // User-defined `interface File` is NOT treated as platform File!
  assert.deepEqual(derive(join(root, "custom.ts")), {
    stat: {
      description: "Describe a path on disk.",
      inputSchema: { ...object({ file: { $ref: "#/$defs/File" } }), $defs: { File: object({ path: { type: "string" }, bytes: { type: "number" } }) } },
      outputSchema: sent({ path: { type: "string" }, bytes: { type: "number" } }),
    },
  });
});

const onlyFile = "a function that returns a file returns exactly a File";
const uncounted = "nothing says how many files this type holds; use a list of files & MaxItems<N>";
const noInput = "a caller cannot say who it is in an argument; call context() inside the function";
const misplaced = "a function is named by its const, so write it at the top level of the file as export const name = app.fn.read(...)";
const reserved = ["then", "tools", "tasks", "resources"];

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
  ["(input: { a: Date; b: Record<number, string>; c: Blob[] }): void => {}", "input.a: Date has methods", "input.b: index signature keys must be string", "input.c[]: Blob has methods"],
  ["(input: { a: string | undefined }): void => {}", "input.a: undefined is not JSON"],
  ["(input: { __proto__: string; [tag]: string; a: { b: string } & MinItems<1> }): void => {}", "input.__proto__: only a plain public property", "input.__@tag", "input.a.~holon.constraints: only a plain public property"],
  ["(input: string[]): void => {}", "input: must be an object"],
  ["(input: any): void => {}", "input: any says nothing"],
  ["(input: Caller): void => {}", `input: ${noInput}`],
  ['(input: { a: Record<string, (Principal | null)[]>; b: Caller & { c: string }; c: Pick<Context, "caller">; d?: Readonly<Partial<Caller>>; e: Named; f: Context }): void => {}', `input.a[key][]: ${noInput}`, `input.b: ${noInput}`, `input.c: ${noInput}`, `input.d: ${noInput}`, `input.e: ${noInput}`, `input.f: ${noInput}`],
  ["(): { user: User } => ({ user: new User() })", "result.user.key: only a plain public property", "result.user.hash: only a plain public property", "result.user.#salt: only a plain public property", "result.user.salt: only a plain public property", "result.user.name: only a plain public property"],
  ["() => ({ hash: '' })", "result: write an explicit return type"],
  ["(): any => ''", "result: any says nothing"],
  ["(input: { a: string & MaxSize<5>; b: HolonFile & Minimum<1> }): void => {}", "input.a: maxSize only applies to file", "input.b: minimum only applies to number"],
  ["(input: { a: HolonFile & { extra: string } }): void => {}", "input.a: only Accept and MaxSize narrow a File"],
  ["(input: { a: File; b: File[]; c: Small[]; d: File & MaxSize<0.5> }): void => {}", "input.a: a File needs its largest size in bytes; add & MaxSize<N>", "input.b[]: a File needs its largest size", "input.b: a list of files needs its largest length; add & MaxItems<N>", "input.c: a list of files needs its largest length", "input.d: a File needs its largest size"],
  ["(input: { a: Record<string, Small>; b: Folder; c: { d: Tree } }): void => {}", ...["a", "b", "c.d"].map(at => `input.${at}: ${uncounted}`)],
  ["(input: { a: Record<string, Json> | Small; b: (Small | Json)[] & MaxItems<2>; c: { d?: Small } | { d?: Json }; e: Small | (Small & MaxSize<4>); f: (Small[] & MaxItems<2>) | Record<string, Json>[]; g: { d: Small; e: string[] } | { d: Json; e: number[] } }): void => {}", ...["a", "b[]", "c", "e", "f", "g"].map(at => `input.${at}: a file could be read as another type of this union`)],
  ["(input: HolonFile): void => {}", "input: must be an object"],
  ["(): File | null => null", `result: ${onlyFile}`],
  ["(): { a: File } => ({ a: new File([], '') })", `result.a: ${onlyFile}`],
];

test("derive refuses, by place, everything that it cannot describe, including task and event effect violations", t => {
  const root = project(t, {
    "app.ts": `${imports}export const app = ${made};\n`,
    "tools.ts": `import type { TaskId, TaskState } from "holon-sh"; import { app } from "./app.ts";
/** Change a row. */
export const change = app.fn.write((): void => {});
/** Change it again. */
export const again = app.fn.write((): void => {});
/** Change one by another name. */
export const peek = app.fn.read((): void => {
  for (const each of [change, again]) each();
  change();
});
/** Add a row. */
export const add = app.fn.write((): void => change(), { destructive: false });
interface Job { job_id: TaskId; state: TaskState }
/** Look at a job. */
export const look = app.fn.read((_: { job_id: TaskId }): Job | null => null);
/** Bad task effects. */
export const badTask = app.task(app.fn.write((): Job => { change(); throw 0; }, { destructive: false }), { get: look });
/** Bad update effects. */
export const badUpdate = badTask.update((_job, { ok }: { ok: boolean }): void => { if (ok) change(); });
/** Bad result effects. */
export const badResult = badTask.result((): string => { add(); return ""; });
/** Bad event effects. */
export const badEvent = app.event({
  now: (): null => { add(); return null; },
  poll: (): { id: number }[] => { change(); return []; },
});
`,
    "misplaced.ts": `import { app } from "./app.ts";
const run = (): void => {};
function declare() { return app.fn.read(run); }
const wrapped = Object.freeze(app.fn.read(run));
let changing = app.fn.read(run);
const { length } = app.fn.read(run);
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
type Small = File & MaxSize<5>;
interface Folder { holds: (Small | Folder)[] & MaxItems<2> }
interface Tree { icon: Small; next?: Tree }
class User { constructor(private key = "") {} private hash = ""; #salt = ""; protected salt = ""; get name(): string { return this.#salt; } }
/** Take a second parameter (old Context style). */
const second = app.fn.read(((input: { a: string }, ctx: Context): void => {}) as any);
// A comment that is not for callers.
const undocumented = app.fn.read((): void => {});
/** Have a name that no tool can have. */
const $price = app.fn.read((): void => {});
interface Job { job_id: TaskId; state: TaskState }
/** Look at a job. */
const look = app.fn.read((_: { job_id: TaskId }): Job | null => null);
const begin = app.fn((): Job => { throw 0; });
/** Be started elsewhere. */
const apart = app.task(begin, { get: look });
/** Start. */
const job = app.task(app.fn((): Job => { throw 0; }), { get: look });
/** Return whatever its job holds. */
const loose = job.result(() => limits);
/** Take what a form can't ask for. */
const listing = job.update((_job, { all }: { all: string[] | null }): void => void all), /** Take what has no fields. */ mapping = job.update((_job, { all }: { all: Record<string, string> | null }): void => void all);
/** Take what a form can't ask for, in a part. */
const nesting = job.update((_job, { at }: { at: { code: string & Pattern<"^a">; ok: boolean } | null }): void => void at);
/** Take one of two types. */
const either = job.update((_job, { it }: { it: string | number | null }): void => void it);
/** Take an answer without its type. */
const untyped = job.update((_job, { it }) => void it);
/** Take an answer that nobody may have given. */
const skipping = job.update((_job, { ok }: { ok?: boolean }): void => void ok);
/** Return an untyped event poll. */
const looseEvent = app.event({ now: () => null, poll: () => [{ id: 1 }] });
${reserved.map(name => `/** Have a name that a client gives another meaning. */\nconst ${name} = app.fn.read((): void => {});`).join("\n")}
${refusals.map(([declared], index) => `/** Refused. */\nconst r${index} = app.fn.read(${declared});`).join("\n")}
`,
  });
  assert.throws(() => derive(join(root, "endless.ts")), /endless\.ts:4: endless input: a type in it nests without end; use Json/);
  for (const [file, expected] of [
    ["tools.ts", [
      `${join(root, "tools.ts")}:8: peek is declared read and called each, which may be destructive`,
      `${join(root, "tools.ts")}:9: peek is declared read and called change, which may be destructive`,
      `${join(root, "tools.ts")}:12: add is declared destructive: false and called change, which may be destructive`,
      `${join(root, "tools.ts")}:17: badTask is declared destructive: false and called change, which may be destructive`,
      `${join(root, "tools.ts")}:19: badUpdate is declared destructive: false and called change, which may be destructive`,
      `${join(root, "tools.ts")}:21: badResult is declared read and called add, which is not read-only`,
      `${join(root, "tools.ts")}:24: badEvent's now is declared read and called add, which is not read-only`,
      `${join(root, "tools.ts")}:25: badEvent is declared read and called change, which may be destructive`,
    ]],
    ["misplaced.ts", Array.from({ length: 5 }, (_, index) => `${join(root, "misplaced.ts")}:${index + 3}: ${misplaced}`)],
    ["server.ts", [
      "16: second: app.fn.read takes one function of (input?: { ... })",
      "18: undocumented: needs a doc comment",
      "20: $price: is not a name a function can have",
      "24: begin: needs a doc comment",
      "30: loose result: write an explicit return type",
      "32: listing input.all: a form can't ask for it: MCP's forms hold text, numbers, and yes or no",
      "32: mapping input.all: a form can't ask for it",
      "34: nesting input.at.code: a form can't ask for it",
      "36: either input.it: an answer is a boolean, or a type or null, which it is when the person declines",
      "38: untyped: takes the job and one named answer, with its type written",
      "40: skipping input.ok: an answer is a boolean, or a type or null",
      "42: looseEvent event: write an explicit return type on poll",
      ...reserved.map((name, index) => `${44 + 2 * index}: ${name}: is not a name a function can have`),
      ...refusals.flatMap(([, ...why], index) => why.map(line => `${44 + 2 * (reserved.length + index)}: r${index} ${line}`)),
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
    "web/main.ts": `import type { Integer } from "holon-sh";\nexport type { default } from "../server.ts";\nexport type Cents = number & Integer;\n`,
    "app.ts": `import { App } from "holon-sh";\nexport const app = ${made};\n`,
    "server.ts": `import "./tools/echo.ts";
import { app } from "./app.ts";
import type { Cents } from "./web/main.ts";
/** Say hello. */
export const hello = app.fn.read((input: { cents: Cents }): string => "hello");
export default app;
`,
    "tools/echo.ts": `\uFEFFimport { app } from "../app.ts";
/** Echo text. */
export const echo = app.fn.read(({ text }: { text: string }): string => text);
/** Shout text. */
export const shout = app.fn.read(({ text }: { text: string }): string => text.toUpperCase());
`,
    "stray.ts": `import { App } from "holon-sh";\nconst app = ${made};\n/** Be alone. */\nexport const alone = app.fn.read((): void => {});\n`,
  });
  cpSync(join(import.meta.dirname, "../packages/node"), join(root, "web/node_modules/holon-sh"), { recursive: true, filter: path => !/node_modules$|src$/.test(path) || path.endsWith("holon-sh") });
  const server = join(root, "server.ts");
  assert.throws(() => derive(server), /strict or strictNullChecks is required in .*tsconfig\.server\.json/);
  writeFileSync(join(root, "tsconfig.server.json"), JSON.stringify(strict));
  await assert.rejects(load(join(root, "stray.ts")), /stray\.ts is not among the TypeScript files of .*tsconfig\.json/);
  const bundle = deriveAll(root);
  const text = object({ text: { type: "string" } });
  assert.deepEqual(bundle.files, {
    "server.ts": { hello: { description: "Say hello.", inputSchema: object({ cents: { type: "integer" } }), ...value({ type: "string" }) } },
    "tools/echo.ts": { echo: { description: "Echo text.", inputSchema: text, ...value({ type: "string" }) }, shout: { description: "Shout text.", inputSchema: text, ...value({ type: "string" }) } },
  });
  assert.deepEqual(deriveAll(join(root, "tools")).files, { "echo.ts": bundle.files["tools/echo.ts"], "../server.ts": bundle.files["server.ts"] });
  writeFileSync(join(root, "server.json"), JSON.stringify({ name: "com.example/orders", $schema: "https://example.com" }));
  assert.deepEqual(deriveAll(root), { ...bundle, servers: { "app.ts": { name: "com.example/orders" } } });
  mkdirSync(join(root, ".holon"));
  writeFileSync(join(root, ".holon/signatures.json"), JSON.stringify(bundle));
  rmSync(join(root, "tsconfig.json"));
  assert.throws(() => deriveAll(root), /needs a tsconfig\.json in /);
  const { default: app } = await load(server);
  const client = await openApp(t, app);
  assert.deepEqual((await client.tools.list()).map(({ name, description }) => [name, description]), [["echo", "Echo text."], ["shout", "Shout text."], ["hello", "Say hello."]]);
  writeFileSync(join(root, "tools/echo.ts"), readFileSync(join(root, "tools/echo.ts"), "utf8").replace("const echo", "const repeat"));
  await assert.rejects(import(`${pathToFileURL(join(root, "tools/echo.ts"))}?changed`), /needs a tsconfig\.json in /);
});

test("a function, task, or event that its app cannot run is refused at its line", async t => {
  const cases: [declared: string, why: RegExp][] = [
    ['it = app.fn.write((): void => {}, { confrim: () => "Sure?" })', /it: app\.fn\.write has no option confrim/],
    ["it = app.fn.read((): void => {}, { page: true })", /it uses page, but its app has none/],
    ["it = app.event({ now: () => null, poll: (): { id?: string }[] => [] })", /each row must be an object with a required id/],
    ["it = app.event({ now: () => null, poll: (): { id: boolean }[] => [] })", /each row must be an object with a required id/],
    ["it = app.event({ now: () => null, poll: (): ({ id: string } | { name: string })[] => [] })", /each row must be an object with a required id/],
    ["it = app.event({ now: () => null, poll: (): string[] => [] })", /each row must be an object with a required id/],
    ["it = app.event({ now: () => null, poll: (): { id: string }[] => [], extra: 1 })", /it: app\.event has no option extra/],
    ["it = app.fn.read(before)", /it: before is already declared/],
    ["it = app.fn.read.call(app, (): void => {}), /** Be next. */ next = app.fn.read((): void => {})", /declares an entry that was not read from its types/],
    ["shared = app.fn.read((): void => {})", /Tool shared is already registered/],
    ["raw = app.fn.read((): void => {})", /Tool raw is already registered/],
    ["it = app.fn.read((input: { file: File & MaxSize<74> }): void => {})", /it takes 74 bytes of files in a call, 100 in base64, and the handler of its app has a maxRequestBodySize of 100; raise that/],
  ];
  const root = project(t, {
    "app.ts": `import { App } from "holon-sh";
export const app = new App({ name: "a", version: "1", description: "An app", handler: { maxRequestBodySize: 100 }, setup: server => void server.registerTool("raw", {}, () => ({ content: [] })) });
/** Be shared. */
export const shared = app.fn.read((): void => {});
`,
    ...Object.fromEntries(cases.map(([declared], index) => [`case${index}.ts`, `import type { MaxSize } from "holon-sh";
import { app, shared as before } from "./app.ts";
/** Be refused. */
export const ${declared};
`])),
    "sources.ts": `import { app } from "./app.ts";
${["string | number", '1 | "a"', '"a"'].map((id, index) => `/** Be kept. */
export const source${index} = app.event({ now: (): null => null, poll: (): { id: ${id} }[] => [] });
`).join("")}`,
  });
  await import(pathToFileURL(join(root, "sources.ts")).href);
  for (const [index, [declared, why]] of cases.entries()) {
    await assert.rejects(import(pathToFileURL(join(root, `case${index}.ts`)).href), ({ message, stack }: Error) => {
      assert.match(message, why, declared);
      assert.match(stack!, new RegExp(`case${index}\\.ts:4:`), declared);
      return true;
    });
  }
});

test("a file that is evaluated again declares what it says then", async t => {
  const declare = (names: string[]) => `import { App } from "holon-sh";\n${names.map(name => `/** Be ${name}. */\nexport const ${name} = ${made}.fn.read((): string => "${name}");`).join("\n")}\n`;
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

test("derived signatures persist across processes without modifying the project and invalidate on any input change", t => {
  const appOptions = { ...compilerOptions, types: ["node", "extra"], paths: { mapped: ["../vendor/node_modules/mapped.d.ts", "../overrides/mapped.ts", "../types/mapped.ts"] } };
  const include = ["extinc/*.ts", "${configDir}/../extcfg/*.ts", "${configDir}/*.ts", "${configDir}/*.js", "${configDir}/tools/**/*.ts", "${configDir}/nested/*.ts", "${configDir}/../shared/*.ts", "${configDir}/linked/*.ts", "${configDir}/.holon/types/*.ts"];
  const tool = (name: string, fn: string, doc = `/** ${name}. */\n`) => `import { App } from "holon-sh";\n${doc}export const ${name} = ${made}.fn.read(${fn});\n`;
  const aug = (mod: string, body: string) => `export {}; declare module "${mod}" { interface ${body} }\n`;
  const pkg = (name: string) => ({ name, types: "index.d.ts" });
  const outer = project(t, {
    "base/tsconfig.base.json": { compilerOptions: appOptions, include },
    "app/package.json": { type: "module" },
    "app/tsconfig.json": { extends: "../base/tsconfig.base.json" },
    "app/nested/package.json": { type: "module", imports: { "#tag": "./a.ts" } },
    "app/nested/a.ts": `export type Tag = "a";\n`, "app/nested/b.ts": `export type Tag = "b";\n`, "app/nested/use.ts": `export type { Tag } from "#tag";\n`,
    "shared/item.ts": `export interface Item { id: string }\n`, "types/mapped.ts": `export interface Mapped { m: "a" }\n`, "ext/ext.ts": `export interface Ext { ok: boolean }\n`,
    "app/node_modules/support/package.json": pkg("support"), "app/node_modules/support/index.d.ts": `export interface Support { k: "hoisted" }\n`,
    "app/node_modules/dep/package.json": { name: "dep", exports: { ".": "./a.d.ts", "./shape": ["./shape/deep/override.d.ts", "./shape.d.ts", "./shape/index.d.ts"], "./package.json": "./package.json" } },
    "app/node_modules/dep/a.d.ts": `export interface Dep { v: "a" }\n`, "app/node_modules/dep/b.d.ts": `import type { Support } from "support"; export interface Dep { v: "b"; sup?: Support }\n`,
    "app/node_modules/dep/shape/package.json": { type: "module" }, "app/node_modules/dep/shape/index.d.ts": `export interface Shape { s: "a" }\n`,
    "store/linkdep-v1/package.json": pkg("linkdep"), "store/linkdep-v1/index.d.ts": `export interface LinkDep { l: "v1" }\n`,
    "store/linkdep-v2/package.json": pkg("linkdep"), "store/linkdep-v2/index.d.ts": `export interface LinkDep { l: "v2" }\n`,
    "elsewhere/more.ts": tool("more", '(): string => "more"'),
    "store/rev-1.d.ts": aug("../shared/item.ts", `Item { rev: "1" }`),
    "store/rev-2.d.ts": aug("../shared/item.ts", `Item { rev: "2" }`),
    "app/server.ts": `\uFEFFimport { App } from "holon-sh";\nimport type { Item } from "../shared/item.ts";\nimport type { Mapped } from "mapped";\nimport type { Ext } from "./linked/ext.ts";\nimport type { Tag } from "./nested/use.ts";\nimport type { Dep } from "dep";\nimport type { Shape } from "dep/shape";\nimport type { LinkDep } from "linkdep";\ndeclare global { interface GlobalExtra { ok: boolean } }\nconst app = ${made};\n/** Look up an item. */\nexport const lookup = app.fn.read(({ id }: { id: string }): { item: Item; mapped: Mapped; ext: Ext; tag: Tag; dep: Dep; shape: Shape; link: LinkDep; global: GlobalExtra } => ({ item: { id, rev: "1" }, mapped: { m: "a" }, ext: { ok: true }, tag: "a", dep: { v: "a" }, shape: { s: "a" }, link: { l: "v1" }, global: { ok: true } }));\nexport default app;\n`,
  });
  const root = join(outer, "app"), server = join(root, "server.ts"), pgdata = join(root, "pgdata"), outerPkg = join(outer, "package.json"), cacheRoot = temporary(t);
  const relink = (link: string, dest: string) => (rmSync(link, { force: true }), symlinkSync(dest, link));
  const rewrite = (name: string, from: string, to: string) => {
    writeFileSync(join(root, name), readFileSync(join(root, name), "utf8").replace(from, to));
    utimesSync(join(root, name), 0, 0);
  };
  const damageCache = () => {
    for (const entry of readdirSync(cacheRoot, { recursive: true, withFileTypes: true }).filter(each => each.isFile())) {
      const file = join(entry.parentPath, entry.name);
      writeFileSync(file, readFileSync(file, "utf8").replaceAll('"const":"a"', '"const":"z"'));
    }
  };
  const extCfg = (extra?: object) => ({ extends: "../base/tsconfig.base.json", compilerOptions: { ...appOptions, ...extra } });
  for (const dir of ["overrides", "base/extinc", "extcfg", "app/node_modules/dep/shape/deep", "app/node_modules/@types/extra"]) mkdirSync(join(outer, dir), { recursive: true });
  for (const [link, dest] of [["app/linked", "ext"], ["app/node_modules/linkdep", "store/linkdep-v1"], ["shared/rev.d.ts", "store/rev-1.d.ts"]] as const) relink(join(outer, link), join(outer, dest));
  const { NODE_PATH: _, ...childEnv } = process.env;
  type Result = { ok: boolean; value?: { lookup?: { outputSchema?: unknown }; files?: Record<string, unknown> }; message?: string; missingTs?: boolean };
  const run = (fn: "derive" | "deriveAll", target: string, allowCompiler = true): Result => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import cp from "node:child_process";
    if (${!allowCompiler}) cp.spawn = () => { throw new Error("compiler spawned"); };
    const api = await import(${JSON.stringify(import.meta.resolve("holon-sh/signatures"))});
    let result;
    try { result = { ok: true, value: api[${JSON.stringify(fn)}](${JSON.stringify(target)}) }; }
    catch (error) { result = { ok: false, message: error.message, missingTs: error instanceof api.MissingTypeScript }; }
    console.log(JSON.stringify(result));
  `], { cwd: root, env: { ...childEnv, TMPDIR: cacheRoot }, encoding: "utf8" }));
  const has = (re: RegExp) => (r: Result) => assert.match(JSON.stringify(r.value?.lookup?.outputSchema), re);
  for (const name of ["nested/b.ts", "node_modules/dep/b.d.ts"]) utimesSync(join(root, name), 0, 0);
  mkdirSync(pgdata, { mode: 0o000 }); chmodSync(outerPkg, 0o000);
  let first: Result;
  try { first = run("derive", server); } finally { chmodSync(pgdata, 0o700); rmSync(pgdata, { recursive: true }); chmodSync(outerPkg, 0o600); }
  has(/"tag":\{"const":"a"\}/)(first);
  assert.equal(existsSync(join(root, ".holon")), false);
  assert.deepEqual(run("derive", server), first);
  writeFiles(root, { "dist/index.html": "<p>page</p>", "dist/index.js": "", "server.json": { name: "com.example/app" } });
  assert.deepEqual(run("derive", server, false), first);
  assert.deepEqual(run("deriveAll", root, false).value?.files?.["server.ts"], first.value);
  const cases: [() => void, (r: Result) => void, ("derive" | "deriveAll")?, string?][] = [
    [damageCache, r => assert.deepEqual(r, first)],
    [() => writeFiles(outer, { "shared/second.d.ts": aug("./item.ts", "Item { sku: string }") }), has(/"sku"/)],
    [() => writeFiles(outer, { "base/extinc/aug.d.ts": aug("../../shared/item.ts", "Item { ext?: boolean }") }), has(/"ext":\{"type":"boolean"\}/)],
    [() => writeFiles(outer, { "extcfg/cfg.d.ts": aug("../shared/item.ts", "Item { cfg?: number }") }), has(/"cfg":\{"type":"number"\}/)],
    [() => writeFiles(outer, { "ext/more.d.ts": aug("./ext.ts", "Ext { count: number }") }), has(/"count"/)],
    [() => writeFiles(root, { ".holon/types/gen.d.ts": aug("../../../shared/item.ts", "Item { gen?: boolean }") }), has(/"gen":\{"type":"boolean"\}/)],
    [() => writeFiles(root, { "nested/package.json": { type: "module", imports: { "#tag": "./b.ts" } } }), has(/"tag":\{"const":"b"\}/)],
    [() => rewrite("nested/b.ts", '"b"', '"c"'), has(/"tag":\{"const":"c"\}/)],
    [() => writeFiles(root, { "node_modules/dep/package.json": { name: "dep", exports: { ".": "./b.d.ts", "./shape": ["./shape/deep/override.d.ts", "./shape.d.ts", "./shape/index.d.ts"], "./package.json": "./package.json" } } }), has(/"v":\{"const":"b"\}/)],
    [() => rewrite("node_modules/dep/b.d.ts", '"b"', '"c"'), has(/"v":\{"const":"c"\}/)],
    [() => writeFiles(root, { "node_modules/dep/node_modules/support/package.json": pkg("support"), "node_modules/dep/node_modules/support/index.d.ts": `export interface Support { k: "nested" }\n` }), has(/"k":\{"const":"nested"\}/)],
    [() => writeFiles(root, { "node_modules/dep/shape.d.ts": `export interface Shape { s: "b" }\n` }), has(/"s":\{"const":"b"\}/)],
    [() => writeFiles(root, { "node_modules/dep/shape/deep/override.d.ts": `export interface Shape { s: "c" }\n` }), has(/"s":\{"const":"c"\}/)],
    [() => writeFiles(root, { "node_modules/@types/extra/index.d.ts": `interface GlobalExtra { added?: string }\n` }), has(/"added":\{"type":"string"\}/)],
    [() => relink(join(root, "node_modules/linkdep"), join(outer, "store/linkdep-v2")), has(/"l":\{"const":"v2"\}/)],
    [() => relink(join(outer, "shared/rev.d.ts"), join(outer, "store/rev-2.d.ts")), has(/"rev":\{"const":"2"\}/)],
    [() => writeFiles(outer, { "overrides/mapped.ts": `export interface Mapped { m: "b" }\n` }), has(/"m":\{"const":"b"\}/)],
    [() => writeFiles(outer, { "vendor/node_modules/package.json": { type: "module", imports: { "#m": "./a.d.ts" } }, "vendor/node_modules/a.d.ts": `export type V = "v1";\n`, "vendor/node_modules/b.d.ts": `export type V = "v2";\n`, "vendor/node_modules/mapped.d.ts": `import type { V } from "#m"; export interface Mapped { m: V }\n` }), has(/"m":\{"const":"v1"\}/)],
    [() => writeFiles(outer, { "vendor/node_modules/package.json": { type: "module", imports: { "#m": "./b.d.ts" } } }), has(/"m":\{"const":"v2"\}/)],
    [() => { writeFiles(outer, { "types/settings.json": { id: "a" }, "app/tsconfig.json": extCfg({ resolveJsonModule: true, paths: { ...appOptions.paths, settings: ["../overrides/settings.json", "../types/settings.json"] } }), "app/json.ts": `import type depPkg from "dep/package.json" with { type: "json" };\nimport type settings from "settings" with { type: "json" };\n${tool("lookup", `(): { id: typeof settings.id; pkg: typeof depPkg.name } => ({ id: "a", pkg: "dep" })`)}` }); assert.equal(run("derive", join(root, "json.ts")).ok, true); assert.equal(run("derive", join(root, "json.ts"), false).ok, true); writeFiles(outer, { "overrides/settings.json": { id: 1 } }); }, r => { has(/"id":\{"type":"number"\}/)(r); rmSync(join(root, "json.ts")); }, "derive", join(root, "json.ts")],
    [() => { writeFiles(outer, { "store/global.d.ts": "interface GlobalExtra { rooted?: string }\n", "app/tsconfig.json": extCfg({ types: ["*"], typeRoots: ["../roots"] }) }); mkdirSync(join(outer, "roots")); assert.equal(run("derive", server).ok, true); writeFiles(outer, { "roots/shared/package.json": { types: "../../store/global.d.ts" } }); }, has(/"rooted":\{"type":"string"\}/)],
    [() => writeFiles(root, { "tsconfig.json": extCfg({ strict: false }) }), r => { assert.equal(r.ok, false); assert.match(String(r.message), /strict or strictNullChecks is required/); }],
    [() => writeFiles(root, { "tsconfig.json": extCfg(), "extra.ts": tool("hi", '(): string => "hi"') }), r => { assert.ok("extra.ts" in r.value!.files!); assert.deepEqual(run("deriveAll", root, false), r); }, "deriveAll", root],
    [() => writeFiles(root, { "tools/text/deep.ts": tool("deep", '(): string => "deep"') }), r => assert.ok("tools/text/deep.ts" in r.value!.files!), "deriveAll", root],
    [() => relink(join(root, "tools/linked"), join(outer, "elsewhere")), r => assert.ok("tools/linked/more.ts" in r.value!.files!), "deriveAll", root],
    [() => { writeFiles(root, { "tsconfig.json": extCfg({ allowJs: true }) }); assert.equal(run("deriveAll", root).ok, true); writeFiles(root, { "plain.js": tool("bye", '() => "bye"') }); }, r => assert.ok("plain.js" in r.value!.files!), "deriveAll", root],
    [() => writeFiles(root, { "broken.ts": tool("bad", "(): void => {}", "") }), r => { assert.equal(r.ok, true); assert.equal(run("derive", server, false).ok, true); assert.match(String(run("derive", join(root, "broken.ts")).message), /needs a doc comment/); assert.match(String(run("deriveAll", root).message), /needs a doc comment/); }],
    [() => rmSync(join(outer, "node_modules")), r => assert.deepEqual([r.ok, r.missingTs], [false, true])],
  ];
  for (const [mutate, check, fn = "derive", target = server] of cases) { mutate(); check(run(fn, target)); }
});
