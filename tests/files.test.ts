import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { acceptedContent, createMcpHandler, fromJsonSchema, inputRequired, McpServer, type CallToolResult, type InputRequiredResult, type JSONObject } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import { bindApps, createApps, type AppClient, type CompleteResult, type EndpointBinding, type ToolCallOptions } from "holon-sh/runtime";
import { EXTENSION } from "holon-sh/ext/files";
import { atEnd, environment, listen, readBody, scripted } from "./helpers.ts";
const fileInput = { type: "object", "x-mcp-file": { maxSize: 64 }, properties: { id: { type: "string" }, name: { type: "string" }, mimeType: { type: "string" }, size: { type: "integer" }, digest: { type: "object" }, data: { type: "string" } }, required: ["id", "mimeType", "size"] };
const schema = {
  type: "object",
  properties: {
    file: { $ref: "#/$defs/file" },
    more: { type: "array", items: { anyOf: [{ type: "string" }, { $ref: "#/$defs/file" }] } },
    bag: { type: "object", properties: { named: { type: "string" } }, additionalProperties: { $ref: "#/$defs/file" } },
    checked: { ...fileInput, "x-mcp-file": { maxSize: 5 }, required: [...fileInput.required, "digest"] },
    bucket: { type: "string", "x-mcp-header": "Bucket" },
  },
  $defs: { file: fileInput },
};

interface FileArgument { id: string }
interface Call { args: { file: FileArgument; more: FileArgument[] }; requestState?: string; inputResponses?: Record<string, unknown> }
interface Stored { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }
type Reply = CallToolResult | InputRequiredResult;

async function files(t: TestContext, { settings, tool, storage = () => [200] }: { settings: JSONObject; tool: (call: Call) => Reply; storage?: (entry: Stored) => [number, string?] }) {
  const calls: Call[] = [];
  const stored: Stored[] = [];
  const callHeaders: IncomingHttpHeaders[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "files", version: "1" }, { capabilities: { extensions: { [EXTENSION]: settings } } });
    server.registerTool("save", { inputSchema: fromJsonSchema(schema) }, async (args, ctx) => {
      const call = { args: args as Call["args"], requestState: ctx.mcpReq.requestState() as string | undefined, inputResponses: ctx.mcpReq.inputResponses };
      calls.push(call);
      return tool(call);
    });
    return server;
  }, { legacy: "reject" });
  const dispatch = toNodeHandler(handler);
  const http = createServer(async (req, res) => {
    const body = await readBody(req);
    if (req.url !== "/mcp") {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: body.toString() };
      stored.push(entry);
      const [status, reply] = storage(entry);
      return void res.writeHead(status).end(reply);
    }
    const message = body.length ? JSON.parse(body.toString()) : undefined;
    if (req.headers["mcp-method"] === "tools/call") callHeaders.push(req.headers);
    if (message?.params?.requestState === "lost") return void res.destroy();
    void dispatch(req, res, message).catch(() => res.destroy());
  });
  const endpoint = await listen(t, http, () => handler.close());
  const origin = endpoint.slice(0, -"/mcp".length);
  const app = (binding?: Partial<EndpointBinding>) => {
    const { files: client } = bindApps({ name: "script", version: "1" }, { files: { tools: [{ name: "save", inputSchema: schema }] } }, { files: { endpoint, fileOrigins: [origin], authProvider: { token: async () => "secret" }, ...binding } }, { signal: atEnd(t) });
    return { save: async (input: Record<string, unknown>, options?: ToolCallOptions) => await client.save(input, options) as CompleteResult<unknown> };
  };
  return { origin, calls, stored, callHeaders, app };
}

const text = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const textOf = (result: CompleteResult<unknown>) => (result.content[0] as { text: string }).text;
const uploadRequired = (uploads: object[], requestState = "state") => ({ resultType: "upload_required", content: [], uploads, requestState }) as unknown as Reply;
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");

type FileInput = { id: string; name?: string; mimeType: string; size: number };
type Json = null | string | Json[] | { [key: string]: Json };
void (({ save, open, tools, tasks }: AppClient<{ inputs: { save: { file?: FileInput; more?: Array<string | FileInput>; pair?: [string, FileInput?]; note?: Json }; open: { id: string } }; outputs: {}; returns: {}; resources: {}; subscriptions: {}; occurrences: {} }>, blob: Blob) => {
  save();
  // @ts-expect-error
  open();
  save({ file: blob, more: ["note", blob], pair: ["note", blob], note: [{ key: ["value"] }] });
  save({ file: { id: "empty", mimeType: "text/plain", size: 0 } });
  tools.call({ name: "save", arguments: { file: blob } });
  tasks.start({ name: "save", arguments: { file: blob } });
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

test("small files travel inline with their digest when the schema requires it, and files the server cannot take never leave", { timeout: 10000 }, async t => {
  const server = await files(t, { settings: { maxInlineBytes: 8 }, tool: ({ args }) => text(args) });
  const app = server.app();
  const result = await app.save({ checked: new File(["hello"], "dir\\a.txt", { type: "text/plain" }), more: ["note", new Blob([])], bag: { extra: new Blob(["ok"]), constructor: new Blob(["c"]) } });
  const { checked, more, bag } = JSON.parse(textOf(result));
  assert.deepEqual({ ...checked, id: typeof checked.id }, { id: "string", name: "a.txt", mimeType: "text/plain", size: 5, digest: { algorithm: "sha-256", value: sha256("hello") }, data: Buffer.from("hello").toString("base64") });
  assert.deepEqual({ ...more[1], id: typeof more[1].id }, { id: "string", mimeType: "application/octet-stream", size: 0 });
  assert.equal(bag.extra.data, Buffer.from("ok").toString("base64"));
  assert.equal(bag.constructor.data, Buffer.from("c").toString("base64"));
  for (const input of [{ file: new Blob(["123456789"]) }, { checked: new Blob(["sixth!"]) }, { other: new Blob(["x"]) }]) await assert.rejects(app.save(input));
  assert.equal(server.calls.length, 1);
});

test("a file argument is found behind a chain of schema references too long to follow by recursion", { timeout: 10000 }, async t => {
  const { origin, calls } = await files(t, { settings: { maxInlineBytes: 8 }, tool: () => text("saved") });
  const length = 20000;
  const $defs = Object.fromEntries(Array.from({ length }, (_, index) => [index, index + 1 < length ? { $ref: `#/$defs/${index + 1}` } : fileInput]));
  const inputSchema = { type: "object", properties: { file: { $ref: "#/$defs/0" } }, $defs };
  const { files: client } = bindApps({ name: "script", version: "1" }, { files: { tools: [{ name: "save", inputSchema }] } }, { files: { endpoint: `${origin}/mcp` } }, { signal: atEnd(t) });
  await client.save({ file: new Blob(["hello"]) });
  assert.partialDeepStrictEqual(calls, [{ args: { file: { size: 5, data: Buffer.from("hello").toString("base64") } } }]);
});

test("out-of-band files go to a url target without credentials and a path target with the MCP credential, then the call is retried", { timeout: 10000 }, async t => {
  const server = await files(t, {
    settings: { upload: {} },
    tool: ({ args, requestState }) => requestState === "state"
      ? text("saved")
      : uploadRequired([
        { fileId: args.file.id, url: `${server.origin}/storage/a?sig=x`, headers: { "Content-Type": "text/plain" }, credentials: "omit" },
        { fileId: args.more[0].id, path: "/uploads/b", credentials: "include", _meta: { ignored: true } },
      ]),
  });
  const result = await server.app().save({ bucket: "docs", file: new File(["alpha"], "a.txt", { type: "text/plain" }), more: [new Blob(["beta!"], { type: "application/x-beta" })] });
  assert.equal(textOf(result), "saved");
  const transfers = server.stored.map(({ method, url, headers, body }) => [method, url, body, headers["content-type"], headers.authorization]).sort();
  assert.deepEqual(transfers, [["PUT", "/mcp/uploads/b", "beta!", undefined, "Bearer secret"], ["PUT", "/storage/a?sig=x", "alpha", "text/plain", undefined]]);
  assert.equal(server.calls.length, 2);
  assert.deepEqual(server.calls[1].args, server.calls[0].args);
  assert.deepEqual(server.callHeaders.map(headers => headers["mcp-param-bucket"]), ["docs", "docs"]);
});

test("a form target gets the fields in order and the file last with an escaped base name", { timeout: 10000 }, async t => {
  const form = { fields: [{ name: "key", value: "staging/1" }, { name: "policy", value: "p" }], fileField: "file" };
  const server = await files(t, {
    settings: { upload: {} },
    tool: ({ args, requestState }) => requestState ? text("saved") : uploadRequired([{ fileId: args.file.id, url: `${server.origin}/form`, method: "POST", form, credentials: "omit" }]),
  });
  await server.app().save({ file: new File(["form body"], 'C:\\dir\\q"uote\r\n.txt', { type: "text/plain;charset=utf-8" }) });
  const [{ method, headers, body }] = server.stored;
  const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(headers["content-type"] ?? "")?.[1];
  assert.ok(boundary);
  assert.equal(method, "POST");
  const part = (disposition: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\n\r\n${value}\r\n`;
  assert.equal(body, part('name="key"', "staging/1") + part('name="policy"', "p") + part('name="file"; filename="q%22uote%0D%0A.txt"\r\nContent-Type: text/plain;charset=utf-8', "form body") + `--${boundary}--\r\n`);
});

test("a rejected target or an unreachable address leaves the tool not run and nothing transferred", { timeout: 10000 }, async t => {
  let target: object = {};
  const server = await files(t, { settings: { upload: {} }, tool: ({ args }) => uploadRequired([{ fileId: args.file.id, credentials: "omit", ...target }]) });
  const allowlisted = server.app();
  const open = server.app({ fileOrigins: undefined });
  const cases: Array<[typeof open, object, RegExp]> = [
    [allowlisted, { url: "https://storage.example/u" }, /rejected \(url is not on fileOrigins\)/],
    [allowlisted, { path: "/u", headers: { Authorization: "Bearer stolen" } }, /rejected \(header Authorization is not allowed\)/],
    [allowlisted, { path: "/u/../mcp" }, /rejected \(path is not a valid path\)/],
    [open, { url: `${server.origin}/u` }, /rejected \(url is not https\)/],
    [open, { url: "https://localhost:4433/u" }, /failed \(the host has no globally reachable address\)/],
    [open, { url: "https://[::ffff:127.0.0.1]:4433/u" }, /failed \(the address is not globally reachable\)/],
  ];
  for (const [app, value, message] of cases) {
    target = value;
    await assert.rejects(app.save({ file: new Blob(["x"]) }), (error: Error) => message.test(error.message) && /; the tool did not run\.$/.test(error.message) && !error.message.includes("stolen"));
  }
  assert.equal(server.calls.length, cases.length);
  assert.deepEqual(server.stored, []);
});

test("a failed PUT is tried again and a failed POST is not, and the call is not retried", { timeout: 10000 }, async t => {
  let target: object = {};
  const server = await files(t, { settings: { upload: {} }, storage: () => [503], tool: ({ args }) => uploadRequired([{ fileId: args.file.id, url: `${server.origin}/u`, credentials: "omit", ...target }]) });
  const app = server.app();
  for (const value of [{}, { method: "POST" }]) {
    target = value;
    await assert.rejects(app.save({ file: new Blob(["x"]) }), /the tool did not run\.$/);
  }
  const [puts, posts] = ["PUT", "POST"].map(method => server.stored.filter(entry => entry.method === method).length);
  assert.ok(puts > 1 && posts === 1, JSON.stringify({ puts, posts }));
  assert.equal(server.calls.length, 2);
});

test("a second upload request fails the call without a transfer, and a retry without a response has an unknown outcome", { timeout: 10000 }, async t => {
  let state = "again";
  const server = await files(t, { settings: { upload: {} }, tool: ({ args }) => uploadRequired([{ fileId: args.file.id, url: `${server.origin}/u`, credentials: "omit" }], state) });
  const app = server.app();
  await assert.rejects(app.save({ file: new Blob(["x"]) }), /the tool did not run\.$/);
  assert.deepEqual([server.stored.length, server.calls.length], [1, 2]);
  state = "lost";
  await assert.rejects(app.save({ file: new Blob(["x"]) }), /the outcome is unknown; the tool may have run/);
  assert.deepEqual([server.stored.length, server.calls.length], [2, 3]);
});

test("questions before and after an upload are answered, and the retry that answers the upload does not repeat them", { timeout: 10000 }, async t => {
  const answer = z.object({ value: z.string() });
  const ask = (key: string, requestState: string) => inputRequired({ inputRequests: { [key]: inputRequired.elicit({ message: key, requestedSchema: answer }) }, requestState });
  const server = await files(t, {
    settings: { upload: {} },
    tool: ({ args, requestState, inputResponses }) => {
      if (!requestState) return ask("folder", "asked");
      if (requestState === "asked") return uploadRequired([{ fileId: args.file.id, url: `${server.origin}/u`, credentials: "omit" }], `uploading:${acceptedContent(inputResponses, "folder", answer)?.value}`);
      if (requestState.startsWith("uploading:")) return ask("confirm", `confirm:${requestState.slice(10)}`);
      return text(`saved to ${requestState.slice(8)} after ${acceptedContent(inputResponses, "confirm", answer)?.value}`);
    },
  });
  const asked: string[] = [];
  const result = await server.app().save({ file: new Blob(["x"]) }, { elicit: ({ message }) => { asked.push(message); return { action: "accept", content: { value: message === "folder" ? "inbox" : "yes" } }; } });
  assert.equal(textOf(result), "saved to inbox after yes");
  assert.deepEqual(asked, ["folder", "confirm"]);
  assert.equal(server.stored.length, 1);
  assert.deepEqual(server.calls.map(({ inputResponses }) => Object.keys(inputResponses ?? {})), [[], ["folder"], [], ["confirm"]]);
});

test("downloads are fetched through handles that check their target, size and digest, their targets leave the result, and a file whose fields do not have their types is left out", { timeout: 10000 }, async t => {
  const target = (name: string, size: number, digest?: string) => ({ name, mimeType: "text/csv", size, ...(digest && { digest: { algorithm: "sha-256", value: digest } }), url: `${server.origin}/d/${name}?sig=x`, credentials: "omit" });
  const server = await files(t, {
    settings: {},
    storage: () => [200, "a,b\n1,2"],
    tool: () => ({ ...text("Exported."), _meta: { [EXTENSION]: { downloads: [
      target("good.csv", 7, sha256("a,b\n1,2")), target("long.csv", 6), target("forged.csv", 7, sha256("other")),
      { ...target("elsewhere.csv", 7), url: "https://storage.example/d" },
      { ...target("beside.csv", 7), url: undefined, path: "/beside.csv" },
      { ...target("sizeless.csv", 7), size: "7" },
      { ...target("undigested.csv", 7), digest: { algorithm: "md5", value: "x" } },
    ] }, kept: true } }),
  });
  const result = await server.app().save({});
  assert.deepEqual([EXTENSION in (result._meta ?? {}), result._meta?.kept], [false, true]);
  const [good, long, forged, elsewhere] = result.downloads ?? [];
  assert.deepEqual(result.downloads?.map(({ name, size }) => [name, size]), [["good.csv", 7], ["long.csv", 6], ["forged.csv", 7], ["elsewhere.csv", 7], ["beside.csv", 7]]);
  const blob = await good.blob();
  assert.deepEqual([await blob.text(), blob.type], ["a,b\n1,2", "text/csv"]);
  await assert.rejects(long.blob());
  await assert.rejects(forged.blob());
  await assert.rejects(elsewhere.blob(), /"elsewhere\.csv" was refused: its target was rejected \(url is not on fileOrigins\)/);

  // An environment-bound client fetches files with undici's own fetch, not the global one.
  environment(t, { FILES_MCP_URL: `${server.origin}/mcp` });
  const { files: bound } = createApps({ name: "script", version: "1" }, { files: null });
  const { downloads } = await bound.tools.call({ name: "save", arguments: {} }) as CompleteResult<unknown>;
  assert.equal(await (await downloads!.at(-1)!.blob()).text(), "a,b\n1,2");
});

test("a server that asks for consent at discovery gets a file's bytes only after consent, and never with state bound to the call without them", { timeout: 10000 }, async t => {
  const consent = { error: { code: 1002, message: "Let caller act as you" } };
  const supported = { result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { [EXTENSION]: { maxInlineBytes: 1024 } } } } };
  let discovery: typeof consent | typeof supported | undefined;
  let requestState: string | undefined;
  const sent: unknown[] = [];
  environment(t, { FILES_MCP_URL: await scripted(t, ({ method, params }) => {
    if (method === "server/discover") return discovery;
    sent.push((params.arguments?.file as { data?: string }).data);
    if (params.inputResponses) return { result: { resultType: "complete", content: [] } };
    return { result: { resultType: "input_required", inputRequests: { allow: { method: "elicitation/create", params: { mode: "url", message: "Let caller act as you", url: "https://console.example/delegations", elicitationId: "allow-1" } } }, requestState } };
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
  requestState = "bound";
  await save(supported);
  assert.deepEqual(sent, [undefined, undefined]);
});
