import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fromJsonSchema, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { App, downloads, File as HolonFile, type Accept, type MaxItems, type MaxSize } from "holon-sh";
import { bindApps, createApps, type AppClient, type CompleteResult, type ToolCallOptions } from "holon-sh/runtime";
import { press } from "./fixtures/press.ts";
import { connectClient, environment, openApp, scripted, serve, start } from "./helpers.ts";

const EXTENSION = "io.modelcontextprotocol/files";
const fileInput = { type: "object", "x-mcp-file": { maxSize: 64 }, properties: { id: { type: "string" }, name: { type: "string" }, mimeType: { type: "string" }, size: { type: "integer" }, digest: { type: "object" }, data: { type: "string" } }, required: ["id", "mimeType", "size"] };
const schema = {
  type: "object",
  properties: {
    file: { $ref: "#/$defs/file" },
    more: { type: "array", items: { anyOf: [{ type: "string" }, { $ref: "#/$defs/file" }] } },
    bag: { type: "object", properties: { named: { type: "string" } }, additionalProperties: { $ref: "#/$defs/file" } },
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
  return { calls, save: async (input: Record<string, unknown>) => await client.save(input) as CompleteResult<unknown> };
}

const text = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");

type Json = null | string | Json[] | { [key: string]: Json };
void (({ save, attach, open, tools, tasks }: AppClient<{ inputs: { attach: { receipt: File; more?: Array<{ scan: File }> }; save: { file?: File; more?: Array<string | File>; pair?: [string, File?]; note?: Json }; open: { id: string } }; outputs: {}; returns: {}; resources: {}; subscriptions: {}; occurrences: {} }>, file: File) => {
  save();
  // @ts-expect-error
  open();
  save({ file, more: ["note", file], pair: ["note", file], note: [{ key: ["value"] }] });
  // @ts-expect-error
  save({ file: { id: "empty", mimeType: "text/plain", size: 0 } });
  tools.call({ name: "save", arguments: { file } });
  tasks.start({ name: "save", arguments: { file } });
  attach({ receipt: file, more: [{ scan: file }] });
  const sent = { id: "a", mimeType: "text/plain", size: 4, data: "cGFpZA==" };
  attach.prepare({ receipt: sent, more: [{ scan: sent }] });
  tools.prepare({ name: "attach", arguments: { receipt: sent } });
  // @ts-expect-error
  attach({ receipt: { type: "text/plain", size: 4, stream: "paid" } });
  // @ts-expect-error
  attach.prepare({ receipt: file });
  // @ts-expect-error
  attach.prepare({ receipt: sent, more: [{ scan: file }] });
  // @ts-expect-error
  tools.prepare({ name: "attach", arguments: { receipt: file } });
  // @ts-expect-error
  save.prepare({ file });
  // @ts-expect-error
  tools.prepare({ name: "save", arguments: { file } });
  // @ts-expect-error
  save({ file: "note" });
  // @ts-expect-error
  save({ pair: [file, "note"] });
  // @ts-expect-error
  save({ note: file });
});

test("holon-sh exports platform File, sends files inline, and rejects files exceeding server limits", { timeout: 10000 }, async t => {
  assert.equal(HolonFile, globalThis.File);
  const { calls, save } = await files(t, { maxInlineBytes: 8 }, () => text("saved"));
  const record = (id: string, body: string) => ({ id, mimeType: "application/octet-stream", size: body.length, digest: { algorithm: "sha-256", value: sha256(body) }, ...(body && { data: btoa(body) }) });
  class Scan { page = new File(["ok"], ""); }
  await save({ file: new File(["hello"], "dir\\a.txt", { type: "text/plain" }), more: ["note", new Blob([])], bag: { extra: new Blob(["c"]) } });
  await save({ bag: new Scan() });
  await save({ file: { toJSON: () => new Blob(["ok"]) } });
  assert.deepEqual(calls, [
    { file: { ...record("file-1", "hello"), name: "a.txt", mimeType: "text/plain" }, more: ["note", record("file-2", "")], bag: { extra: record("file-3", "c") } },
    { bag: { page: record("file-1", "ok") } },
    { file: record("file-1", "ok") },
  ]);
  await assert.rejects(save({ file: new Blob(["12345678"]), more: [new Blob(["9"])] }), { message: "files.save: its files are 9 bytes, over the 8 that the server takes; the tool was not called." });
  assert.equal(calls.length, 3);
});

const album = new App({ name: "com.example/album", version: "0.1.0", description: "Photo albums" });
type Photo = File & Accept<"image/*" | "application/pdf" | ".heic"> & MaxSize<16>;
interface Page { scan: Photo }
let ran = 0;
let checkedUnread = false;

/** Add photos to an album. */
const add = album.fn.write(async ({ photos, pages = [], note }: { photos: (Photo | string)[] & MaxItems<3>; pages?: Page[] & MaxItems<1>; note?: File & MaxSize<4> | null }): Promise<{ added: string[] }> => {
  ran += 1;
  const all = [...photos, ...pages.map(({ scan }) => scan), ...(note ? [note] : [])];
  return { added: await Promise.all(all.map(async photo => {
    if (typeof photo === "string") return photo;
    // Genuine platform File: bytes(), new Blob([file]), and structuredClone(file) all preserve bytes.
    const bytes = await photo.bytes();
    assert.equal(new Blob([photo]).size, bytes.length);
    assert.equal((await structuredClone(photo).bytes()).length, bytes.length);
    return `${photo.name} ${photo.type} ${photo.size} ${Buffer.from(bytes).toString("utf8")}`;
  })) };
}, {
  confirm: ({ photos: [first], note }) => {
    if (note) {
      assert.equal(note instanceof File, true);
      assert.equal(typeof note.lastModified, "number");
      for (const method of ["bytes", "arrayBuffer", "stream", "text", "slice"] as const) {
        assert.throws(() => (note[method] as () => unknown)(), /confirm cannot read a file/);
      }
      assert.throws(() => new Blob([note]), /confirm cannot read a file/);
      assert.throws(() => new File([note], "copy.txt"), /confirm cannot read a file/);
      assert.throws(() => new Response(note), /confirm cannot read a file/);
      assert.throws(() => Blob.prototype.stream.call(note), TypeError);
      checkedUnread = true;
      note.bytes();
    }
    return typeof first === "object" ? `Add ${first.name}, ${first.type}, ${first.size} bytes?` : null;
  },
});

/** Copy a file. */
const copy = album.fn.read(({ file }: { file: File & MaxSize<4000000>; more?: (File & MaxSize<1000000>)[] & MaxItems<2>; padding?: string }): File => file);

interface Spot { x: number; within?: Spot }
interface Report { text: string; at?: Spot; screenshot?: File & MaxSize<4>; cover?: (File & MaxSize<4>) | null; pages?: Page[] & MaxItems<1> }
interface Search { text: string; like?: File & MaxSize<4> }

/** Report a problem. */
const report = album.fn.write((_input: Report): void => {});

/** Find a photo. */
const find = album.fn.read((_input: Search | { like: File & MaxSize<4> }): void => {});

/** Export a page. */
const print = album.fn.read(({ bytes }: { bytes: number }): File => (bytes ? new File([new Uint8Array(bytes)], "") : Object.assign(new File([], "empty"), { arrayBuffer(): never { throw new Error("no paper"); } })));

/** Say how many calls ran. */
const count = album.fn.read((): { ran: number } => ({ ran }));

const archive = new App({ name: "com.example/archive", version: "0.1.0", description: "An archive", handler: { maxRequestBodySize: 1_000_000 } });

/** Keep a file. */
const keep = archive.fn.write((_input: { page: { is: "thumbnail"; scan: File & MaxSize<1> } | { is: "original"; scan: File & MaxSize<4> }; padding?: string }): void => {});

test("an app takes files from the first function declared to, and keeps the subscribers it had", { timeout: 10000 }, async t => {
  const url = `${await start(t, { default: press })}/mcp`;
  const before = await connectClient(t, url);
  assert.equal(before.getServerCapabilities()?.extensions, undefined);
  const oversized = await press.fetch(new Request("http://press.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "print", arguments: { padding: "a".repeat(4_194_304) } } }),
  }));
  assert.equal(oversized.status, 413);
  assert.match(await oversized.text(), /must not exceed 4194304 bytes/);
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

const jpeg = (name: string, body: string) => new File([body], name, { type: "image/jpeg" });

test("a function receives genuine platform Files at any depth, and confirm sees only unread File metadata", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const client = await openApp(t, album);
  const asked = { confirm: "Add a.jpg, image/jpeg, 5 bytes?" };
  const { added } = await client.call(add, { photos: [jpeg("a.jpg", "alpha"), "b", new File([], "c.HEIC")], pages: [{ scan: new File(["delta"], "d.pdf", { type: "application/pdf;version=2" }) }], note: null }, asked);
  assert.deepEqual(added, ["a.jpg image/jpeg 5 alpha", "b", "c.HEIC application/octet-stream 0 ", "d.pdf application/pdf;version=2 5 delta"]);
  checkedUnread = false;
  await assert.rejects(client.call(add, { photos: ["b"], note: jpeg("n.jpg", "note") }), /add failed/);
  assert.equal(checkedUnread, true);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /\bError: confirm cannot read a file/);
});

test("a returned file is embedded in the result, and its caller takes it out as a genuine File", async t => {
  const client = await openApp(t, album);
  const copied = await client.tools.call({ name: "copy", arguments: { file: new File(["a,b"], "q3 orders.csv", { type: "text/csv" }) } });
  assert.deepEqual(copied.content, [
    { type: "text", text: "q3 orders.csv (text/csv, 3 bytes)" },
    { type: "resource", resource: { uri: "file:///q3%20orders.csv", mimeType: "text/csv", blob: btoa("a,b") } },
  ]);
  const typed = bindApps({ name: "shop", version: "1" }, { album: { tools: [{ name: "copy", inputSchema: { type: "object" } }] } }, { album: { endpoint: client.url } }).album;
  const [returned] = downloads(await typed.copy({ file: new File(["a,b"], "q3 orders.csv", { type: "text/csv" }) }) as CallToolResult);
  assert.ok(returned instanceof File);
  assert.deepEqual([returned.name, returned.type, await returned.text()], ["q3 orders.csv", "text/csv", "a,b"]);

  const printed = await client.call(print, { bytes: 9_000_000 });
  assert.ok(printed instanceof File);
  assert.deepEqual([printed.type, printed.size, (await printed.bytes()).byteLength], ["application/octet-stream", 9_000_000, 9_000_000]);
  t.mock.method(console, "error", () => {});
  await assert.rejects(client.call(print, { bytes: 0 }), /print failed\. The app's logs have the cause/);
});

test("a returned raster image is sent as image content, and downloads reads images and audio", async t => {
  const client = await openApp(t, album);
  for (const [sent, expected] of [
    ["image/png", "image/png"],
    ["image/png; charset=binary", "image/png"],
    ["image/jpeg", "image/jpeg"],
    ["image/gif", "image/gif"],
    ["image/webp", "image/webp"],
  ] as const) {
    const named = await client.tools.call({ name: "copy", arguments: { file: new File(["raw"], "shot.png", { type: sent }) } });
    assert.deepEqual(named.content, [
      { type: "text", text: `shot.png (${expected}, 3 bytes)` },
      { type: "image", mimeType: expected, data: btoa("raw"), _meta: { "sh.holon/name": "shot.png" } },
    ]);
    const got = await client.call(copy, { file: new File(["raw"], "shot.png", { type: sent }) });
    assert.ok(got instanceof File);
    assert.deepEqual([got.name, got.type, await got.text()], ["shot.png", expected, "raw"]);
  }
  const unnamed = await client.tools.call({ name: "copy", arguments: { file: new File(["raw"], "", { type: "image/png" }) } });
  assert.deepEqual(unnamed.content, [
    { type: "text", text: "file (image/png, 3 bytes)" },
    { type: "image", mimeType: "image/png", data: btoa("raw") },
  ]);
  const [unnamedFile] = downloads(unnamed as CallToolResult);
  assert.deepEqual([unnamedFile!.name, unnamedFile!.type, await unnamedFile!.text()], ["", "image/png", "raw"]);

  const svg = await client.tools.call({ name: "copy", arguments: { file: new File(["<svg/>"], "diagram.svg", { type: "image/svg+xml" }) } });
  assert.deepEqual(svg.content, [
    { type: "text", text: "diagram.svg (image/svg+xml, 6 bytes)" },
    { type: "resource", resource: { uri: "file:///diagram.svg", mimeType: "image/svg+xml", blob: btoa("<svg/>") } },
  ]);

  const found = downloads({
    content: [
      { type: "image", mimeType: "image/png", data: btoa("png") },
      { type: "image", mimeType: "image/webp", data: btoa("webp"), _meta: { "sh.holon/name": "../../shot.webp" } },
      { type: "image", mimeType: "image/gif", data: "", _meta: { "sh.holon/name": 123 } },
      { type: "audio", mimeType: "audio/mpeg", data: btoa("ID3"), _meta: { "sh.holon/name": "clip.mp3" } },
    ],
  });
  assert.deepEqual(
    await Promise.all(found.map(async file => [file.name, file.type, await file.text()])),
    [["", "image/png", "png"], ["shot.webp", "image/webp", "webp"], ["", "image/gif", ""], ["clip.mp3", "audio/mpeg", "ID3"]],
  );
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
  const limited = await openApp(t, archive);
  const scan = new File(["scan"], "scan.bin");
  await limited.call(keep, { page: { is: "original", scan }, padding: "a".repeat(900_000) });
  await assert.rejects(limited.call(keep, { page: { is: "original", scan }, padding: "a".repeat(1_000_000) }), /1000000/);
  await assert.rejects(limited.call(keep, { page: { is: "thumbnail", scan } }), /keep did nothing: .* is 4 bytes, over the limit of 1/);
});

test("a function is given a file's safe baseName (and empty string, never 'undefined', when unnamed)", async t => {
  const client = await openApp(t, album);
  for (const [name, given] of [[undefined, "file"], ["../../q3.csv", "q3.csv"], ["..\\..\\q3.csv", "q3.csv"], ["C:D:q3.csv", "q3.csv"], ["a/C:..", "file"], ["a/.", "file"], ["a/", "file"], ["9:30 ..é.csv", "9:30 ..é.csv"]] as const) {
    const { content } = await client.tools.call({ name: "copy", arguments: { file: { id: "a", ...(name !== undefined && { name }), mimeType: "text/plain", size: 0 } } });
    assert.partialDeepStrictEqual(content, [{ text: `${given} (text/plain, 0 bytes)` }]);
  }
});

test("a call whose files are not what the function takes does nothing", async t => {
  const client = await openApp(t, album);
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
  const client = await openApp(t, album);
  const tools = await client.tools.list();
  assert.deepEqual(tools.map(({ name }) => name), ["add", "copy", "report", "find", "print", "count"]);
  assert.deepEqual(tools.filter(tool => !tool.outputSchema).map(({ name }) => name), ["copy", "print"]);
  const [, , rep, fnd, ...rest] = tools;
  assert.deepEqual(Object.keys(rep!.inputSchema.properties!), ["text", "at", "screenshot", "cover", "pages"]);
  const at = { $ref: "#/$defs/Spot" };
  const textSchema = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
  const $defs = { Spot: { type: "object", properties: { x: { type: "number" }, within: at }, required: ["x"], additionalProperties: false } };
  const undeclared = await connectClient(t, `${await start(t, { default: album })}/mcp`);
  assert.deepEqual((await undeclared.listTools()).tools, [
    { ...rep, inputSchema: { ...textSchema, properties: { ...textSchema.properties, at }, $defs } },
    { ...fnd, inputSchema: { type: "object", anyOf: [textSchema] } },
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
    return client.save({ file: new File(["hello"], "hello.txt") }, { elicit: ({ mode }) => { assert.equal(mode, "url"); discovery = then; return { action: "accept" }; }, ...options });
  };

  await save(supported);
  assert.deepEqual(sent.splice(0), [undefined, Buffer.from("hello").toString("base64")]);
  await assert.rejects(save(undefined, { timeout: 150 }), /timed out/i);
  assert.deepEqual(sent.splice(0), [undefined]);
});
