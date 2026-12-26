import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fromJsonSchema, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { App, type MaxItems } from "holon-sh/app";
import { downloads, type Accept, type File, type MaxSize } from "holon-sh/ext/files";
import { bindApps, createApps, type AppClient, type CompleteResult, type ToolCallOptions } from "holon-sh/runtime";
import { testApp } from "holon-sh/testing";
import { press } from "./fixtures/press.ts";
import { connectClient, environment, scripted, serve, start } from "./helpers.ts";

const EXTENSION = "io.modelcontextprotocol/files";
const fileInput = { type: "object", "x-mcp-file": { maxSize: 64 }, properties: { id: { type: "string" }, name: { type: "string" }, mimeType: { type: "string" }, size: { type: "integer" }, digest: { type: "object" }, data: { type: "string" } }, required: ["id", "mimeType", "size"] };
const schema = {
  type: "object",
  properties: {
    file: { $ref: "#/$defs/file" },
    more: { type: "array", items: { anyOf: [{ type: "string" }, { $ref: "#/$defs/file" }] } },
    bag: { type: "object", properties: { named: { type: "string" } }, additionalProperties: { $ref: "#/$defs/file" } },
    checked: { anyOf: [fileInput, { ...fileInput, required: [...fileInput.required, "digest"] }] },
    bucket: { type: "string", "x-mcp-header": "Bucket" },
  },
  $defs: { file: fileInput },
};

async function files(t: TestContext, settings: Record<string, number>, answer: (args: object) => CallToolResult) {
  const calls: object[] = [];
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "files", version: "1" }, { capabilities: { extensions: { [EXTENSION]: settings } } });
    server.registerTool("save", { inputSchema: fromJsonSchema<object>(schema) }, args => {
      calls.push(args);
      return answer(args);
    });
    return server;
  });
  const { files: client } = bindApps({ name: "script", version: "1" }, { files: { tools: [{ name: "save", inputSchema: schema }] } }, { files: { endpoint } });
  return { calls, client, save: async (input: Record<string, unknown>) => await client.save(input) as CompleteResult<unknown> };
}

const text = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const textOf = (result: CompleteResult<unknown>) => (result.content[0] as { text: string }).text;
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const read = (file: File | undefined) => new Response(file?.stream()).text();

type Json = null | string | Json[] | { [key: string]: Json };
void (({ save, attach, open, tools, tasks }: AppClient<{ inputs: { attach: { receipt: File; more?: Array<{ scan: File }> }; save: { file?: File; more?: Array<string | File>; pair?: [string, File?]; note?: Json }; open: { id: string } }; outputs: {}; returns: {}; resources: {}; subscriptions: {}; occurrences: {} }>, blob: Blob) => {
  save();
  // @ts-expect-error
  open();
  save({ file: blob, more: ["note", blob], pair: ["note", blob], note: [{ key: ["value"] }] });
  // @ts-expect-error
  save({ file: { id: "empty", mimeType: "text/plain", size: 0 } });
  tools.call({ name: "save", arguments: { file: blob } });
  tasks.start({ name: "save", arguments: { file: blob } });
  attach({ receipt: blob, more: [{ scan: blob }] });
  const sent = { id: "a", mimeType: "text/plain", size: 4, data: "cGFpZA==" };
  attach.prepare({ receipt: sent, more: [{ scan: sent }] });
  tools.prepare({ name: "attach", arguments: { receipt: sent } });
  // @ts-expect-error
  attach({ receipt: { type: "text/plain", size: 4, stream: "paid" } });
  // @ts-expect-error
  attach.prepare({ receipt: blob });
  // @ts-expect-error
  attach.prepare({ receipt: sent, more: [{ scan: blob }] });
  // @ts-expect-error
  tools.prepare({ name: "attach", arguments: { receipt: blob } });
  // @ts-expect-error
  save.prepare({ file: blob });
  // @ts-expect-error
  tools.prepare({ name: "save", arguments: { file: blob } });
  // @ts-expect-error
  save({ file: "note" });
  // @ts-expect-error
  save({ pair: [blob, "note"] });
  // @ts-expect-error
  save({ note: blob });
});

test("a file is sent wherever the arguments' JSON has one, and one the server cannot take never leaves", { timeout: 10000 }, async t => {
  const { calls, client, save } = await files(t, { maxInlineBytes: 8 }, () => text("saved"));
  const record = (id: string, body: string) => ({ id, mimeType: "application/octet-stream", size: body.length, digest: { algorithm: "sha-256", value: sha256(body) }, ...(body && { data: btoa(body) }) });
  class Scan { page = new Blob(["ok"]); }
  let reads = 0;
  const once: File = { type: "text/plain", size: 2, stream: () => (reads += 1, new Blob(["ok"]).stream()) };
  const disguised = Object.assign(new Blob(["ok"]), { toJSON: () => ({ id: "fake", mimeType: "text/plain", size: 0 }) });
  await save({ file: new globalThis.File(["hello"], "dir\\a.txt", { type: "text/plain" }), more: ["note", new Blob([])], bag: { extra: new Blob(["c"]) } });
  await save({ bag: new Scan() });
  await save({ file: { toJSON: () => new Blob(["ok"]) } });
  await save({ file: disguised, extra: { stream: () => new ReadableStream() } });
  await save({ file: once });
  assert.equal(reads, 1);
  assert.deepEqual(calls, [
    { file: { ...record("file-1", "hello"), name: "a.txt", mimeType: "text/plain" }, more: ["note", record("file-2", "")], bag: { extra: record("file-3", "c") } },
    { bag: { page: record("file-1", "ok") } },
    { file: record("file-1", "ok") },
    { file: record("file-1", "ok"), extra: {} },
    { file: { ...record("file-1", "ok"), mimeType: "text/plain" } },
  ]);
  assert.throws(() => client.save.prepare({ file: disguised }), /cannot carry a file/);
  assert.equal(client.save.prepare({ bag: { notFile: { stream: () => {} } } }).name, "save");
  const badSize = (size: number): File => ({ type: "text/plain", size, stream: () => new Blob([]).stream() });
  for (const args of [
    { file: new Blob(["12345678"]), more: [new Blob(["9"])] },
    { file: badSize(Number.NaN) },
    { file: badSize(-1) },
    { file: new Blob(["123456789"]), more: [badSize(-10)] },
  ]) {
    await assert.rejects(save(args), /; the tool was not called\.$/);
  }
  assert.equal(calls.length, 5);
});

test("downloads gives the files a result embeds, by the base name in their URI", { timeout: 10000 }, async t => {
  const content = [
    { type: "resource" as const, resource: { uri: "https://x.org/%FF/a%2FC:q3%20orders.csv?sig=a/b#c", mimeType: "text/csv", blob: btoa("a,b\n1,2") } },
    { type: "resource" as const, resource: { uri: "note://hello.md", text: "é" } },
    { type: "resource" as const, resource: { uri: "file:///%", blob: "" } },
    { type: "text" as const, text: "Exported." },
  ];
  const { save } = await files(t, {}, () => ({ content }));
  const result = await save({});
  assert.deepEqual(result.content, content);
  const found = await Promise.all(downloads(result).map(async file => [file.name, file.type, file.size, await read(file)]));
  assert.deepEqual(found, [["q3 orders.csv", "text/csv", 7, "a,b\n1,2"], ["hello.md", "text/plain", 2, "é"], [undefined, "application/octet-stream", 0, ""]]);
  assert.deepEqual(downloads({}), []);
});

const album = new App({ name: "com.example/album", version: "0.1.0", description: "Photo albums" });
type Photo = File & Accept<"image/*" | "application/pdf" | ".heic"> & MaxSize<16>;
interface Page { scan: Photo }
let ran = 0;

/** Add photos to an album. */
const add = album.fn.write(async ({ photos, pages = [], note }: { photos: (Photo | string)[] & MaxItems<3>; pages?: Page[] & MaxItems<1>; note?: File & MaxSize<4> | null }): Promise<{ added: string[] }> => {
  ran += 1;
  const all = [...photos, ...pages.map(({ scan }) => scan), ...(note ? [note] : [])];
  return { added: await Promise.all(all.map(async photo => typeof photo === "string" ? photo : `${photo.name} ${photo.type} ${photo.size} ${await read(photo)}`)) };
}, {
  confirm: ({ photos: [first], note }) => {
    if (note) note.stream();
    return typeof first === "object" ? `Add ${first.name}, ${first.type}, ${first.size} bytes?` : null;
  },
});

/** Copy a file. */
const copy = album.fn.read(({ file }: { file: File & MaxSize<4000000>; more?: (File & MaxSize<1000000>)[] & MaxItems<2>; padding?: string }): File => file);

interface Spot { x: number; within?: Spot }
interface Report { text: string; at?: Spot; screenshot?: File & MaxSize<4>; cover?: (File & MaxSize<4>) | null; pages?: Page[] & MaxItems<1> }
interface Search { text: string; like?: File & MaxSize<4> }

/** Report a problem. */
const report = album.fn.write((input: Report): void => {});

/** Find a photo. */
const find = album.fn.read((input: Search | { like: File & MaxSize<4> }): void => {});

/** Export a page. */
const print = album.fn.read(({ bytes }: { bytes: number }): File => new Blob([new Uint8Array(bytes)]));

/** Say how many calls ran. */
const count = album.fn.read((): { ran: number } => ({ ran }));

const archive = new App({ name: "com.example/archive", version: "0.1.0", description: "An archive", handler: { maxRequestBodySize: 1_000_000 } });

/** Keep a file. */
const keep = archive.fn.write((input: { page: { is: "thumbnail"; scan: File & MaxSize<1> } | { is: "original"; scan: File & MaxSize<4> }; padding?: string }): void => {});

async function serving(t: TestContext, app = album) {
  const client = await testApp(app);
  t.after(() => client.close());
  return client;
}

test("an app takes files from the first function declared to, and keeps the subscribers it had", { timeout: 10000 }, async t => {
  const url = `${await start(t, { default: press })}/mcp`;
  const print = { name: "print", arguments: { padding: "a".repeat(4_194_304) } };
  const before = await connectClient(t, url);
  assert.equal(before.getServerCapabilities()?.extensions, undefined);
  await assert.rejects(before.callTool(print), /must not exceed 4194304 bytes/);
  const { closed } = await before.listen({ toolsListChanged: true });
  await import("./fixtures/scan.ts");
  const after = await connectClient(t, url);
  assert.deepEqual(after.getServerCapabilities()?.extensions, { [EXTENSION]: { maxInlineBytes: 1 } });
  const changed = new Promise<void>(resolve => after.setNotificationHandler("notifications/tools/list_changed", () => resolve()));
  await after.listen({ toolsListChanged: true });
  press.notify.toolsChanged();
  await changed;
  await press.close();
  assert.equal(await closed, "graceful");
});

const jpeg = (name: string, body: string) => new globalThis.File([body], name, { type: "image/jpeg" });

test("a function takes files at any depth of its input, and its confirm sees only what they are", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const client = await serving(t);
  const asked = { confirm: "Add a.jpg, image/jpeg, 5 bytes?" };
  const { added } = await client.call(add, { photos: [jpeg("a.jpg", "alpha"), "b", new globalThis.File([], "c.HEIC")], pages: [{ scan: new globalThis.File(["delta"], "d.pdf", { type: "application/pdf;version=2" }) }], note: null }, asked);
  assert.deepEqual(added, ["a.jpg image/jpeg 5 alpha", "b", "c.HEIC application/octet-stream 0 ", "d.pdf application/pdf;version=2 5 delta"]);
  await assert.rejects(client.call(add, { photos: ["b"], note: jpeg("n.jpg", "note") }), /add failed/);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /confirm cannot read a file/);
});

test("a returned file is embedded in the result, whatever its size", async t => {
  const client = await serving(t);
  const copied = await client.tools.call({ name: "copy", arguments: { file: new globalThis.File(["a,b"], "q3 orders.csv", { type: "text/csv" }) } });
  assert.deepEqual(copied.content, [
    { type: "text", text: "q3 orders.csv (text/csv, 3 bytes)" },
    { type: "resource", resource: { uri: "file:///q3%20orders.csv", mimeType: "text/csv", blob: btoa("a,b") } },
  ]);
  const { type, size, stream } = await client.call(print, { bytes: 9_000_000 });
  assert.deepEqual([type, size, (await new Response(stream()).arrayBuffer()).byteLength], ["application/octet-stream", 9_000_000, 9_000_000]);
});

test("an app takes the most bytes of files that one of its functions declares, beside the other arguments, and no more", async t => {
  const connected = await connectClient(t, `${await start(t, { default: album })}/mcp`);
  assert.deepEqual(connected.getServerCapabilities()?.extensions?.[EXTENSION], { maxInlineBytes: 6_000_000 });
  const file = (id: string, size: number) => ({ id, mimeType: "text/plain", size, data: Buffer.alloc(size, "a").toString("base64") });
  const most = { file: file("a", 4_000_000), more: [file("b", 1_000_000), file("c", 1_000_000)] };
  const taken = await connected.callTool({ name: "copy", arguments: { ...most, padding: "a".repeat(4_000_000) } });
  assert.deepEqual((taken.content as object[])[0], { type: "text", text: "file (text/plain, 4000000 bytes)" });
  for (const over of [{ file: file("a", 4_000_001) }, { more: [most.more[0], file("c", 1_000_001)] }, { more: [...most.more, file("d", 1)] }]) {
    assert.equal((await connected.callTool({ name: "copy", arguments: { ...most, ...over } })).isError, true);
  }
  const limited = await serving(t, archive);
  const scan = new Blob(["scan"]);
  await limited.call(keep, { page: { is: "original", scan }, padding: "a".repeat(900_000) });
  await assert.rejects(limited.call(keep, { page: { is: "original", scan }, padding: "a".repeat(1_000_000) }), /1000000/);
  await assert.rejects(limited.call(keep, { page: { is: "thumbnail", scan } }), /keep did nothing: .* is 4 bytes, over the limit of 1/);
});

test("a function is given a file's name without its folders and drives", async t => {
  const client = await serving(t);
  for (const [name, given] of [["../../q3.csv", "q3.csv"], ["..\\..\\q3.csv", "q3.csv"], ["C:D:q3.csv", "q3.csv"], ["a/C:..", "file"], ["a/.", "file"], ["a/", "file"], ["9:30 ..é.csv", "9:30 ..é.csv"]]) {
    const { content } = await client.tools.call({ name: "copy", arguments: { file: { id: "a", name, mimeType: "text/plain", size: 0 } } });
    assert.partialDeepStrictEqual(content, [{ text: `${given} (text/plain, 0 bytes)` }]);
  }
});

test("a call whose files are not what the function takes does nothing", async t => {
  const client = await serving(t);
  const { ran: before } = await client.call(count);
  const photo = { id: "a", name: "a.jpg", mimeType: "image/jpeg", size: 5, data: btoa("alpha") };
  for (const [photos, why] of [
    [[photo, photo], 'two files have the id "a"'],
    [[{ ...photo, size: 17 }], '"a.jpg" is 17 bytes, over the limit of 16'],
    [[{ ...photo, mimeType: "text/plain" }], '"a.jpg" is text/plain, not .heic or application/pdf or image/*'],
    [[{ ...photo, data: undefined }], '"a.jpg" came without its data, and files are taken only inline'],
    [[{ ...photo, data: "YWxwaGE" }], 'the data of "a.jpg" is not base64'],
    [[{ ...photo, size: 4 }], 'the data of "a.jpg" is 5 bytes, not 4'],
  ] as const) {
    const refused = await client.tools.call({ name: "add", arguments: { photos } });
    assert.deepEqual([refused.isError, refused.content], [true, [{ type: "text", text: `add did nothing: ${why}.` }]]);
  }
  for (const wrong of [{ data: null }, { id: "" }, { size: -1 }]) assert.equal((await client.tools.call({ name: "add", arguments: { photos: [{ ...photo, ...wrong }] } })).isError, true);
  assert.equal((await client.call(count)).ran, before);
});

test("a caller that does not declare the files extension is offered each function without the files it can do without", async t => {
  const client = await serving(t);
  const tools = await client.tools.list();
  assert.deepEqual(tools.map(({ name }) => name), ["add", "copy", "report", "find", "print", "count"]);
  assert.deepEqual(tools.map(({ _meta }) => (_meta?.["sh.holon/fn"] as { output: string }).output), ["object", "file", "void", "void", "file", "object"]);
  const [, , report, find, ...rest] = tools;
  assert.deepEqual(Object.keys(report!.inputSchema.properties!), ["text", "at", "screenshot", "cover", "pages"]);
  const at = { $ref: "#/$defs/Spot" };
  const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
  const $defs = { Spot: { type: "object", properties: { x: { type: "number" }, within: at }, required: ["x"], additionalProperties: false } };
  const undeclared = await connectClient(t, `${await start(t, { default: album })}/mcp`);
  assert.deepEqual((await undeclared.listTools()).tools, [
    { ...report, inputSchema: { ...text, properties: { ...text.properties, at }, $defs } },
    { ...find, inputSchema: { type: "object", anyOf: [text] } },
    ...rest,
  ]);
});

test("a server that asks for consent at discovery gets a file's bytes only after consent", { timeout: 10000 }, async t => {
  const consent = { error: { code: 1002, message: "Let caller act as you" } };
  const supported = { result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { [EXTENSION]: { maxInlineBytes: 1024 } } } } };
  let discovery: typeof consent | typeof supported | undefined;
  const sent: unknown[] = [];
  environment(t, { FILES_MCP_URL: await scripted(t, ({ method, params }) => {
    if (method === "server/discover") return discovery;
    sent.push((params.arguments?.file as { data?: string }).data);
    if (params.inputResponses) return { result: { resultType: "complete", content: [] } };
    return { result: { resultType: "input_required", inputRequests: { allow: { method: "elicitation/create", params: { mode: "url", message: "Let caller act as you", url: "https://console.example/delegations", elicitationId: "allow-1" } } } } };
  }) });
  const { files: client } = createApps({ name: "script", version: "1" }, { files: { tools: [{ name: "save", inputSchema: schema }] } });
  const save = (then: typeof discovery, options?: ToolCallOptions) => {
    discovery = consent;
    return client.save({ file: new Blob(["hello"]) }, { elicit: ({ mode }) => { assert.equal(mode, "url"); discovery = then; return { action: "accept" }; }, ...options });
  };

  await save(supported);
  assert.deepEqual(sent.splice(0), [undefined, Buffer.from("hello").toString("base64")]);
  await assert.rejects(save(undefined, { timeout: 150 }), /timed out/i);
  assert.deepEqual(sent.splice(0), [undefined]);
});
