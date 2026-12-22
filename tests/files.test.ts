import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { acceptedContent, createMcpHandler, fromJsonSchema, inputRequired, McpServer, type CallToolResult, type InputRequiredResult, type JSONObject } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import { bindApps, createApps, type CompleteResult, type EndpointBinding, type ToolCallOptions, type ToolClient } from "holon-sh/runtime";
import { EXTENSION } from "holon-sh/ext/files";
import { environment, listen, readBody } from "./helpers.ts";
const fileInput = { type: "object", "x-mcp-file": { maxSize: 64 }, properties: { id: { type: "string" }, name: { type: "string" }, mimeType: { type: "string" }, size: { type: "integer" }, digest: { type: "object" }, data: { type: "string" } }, required: ["id", "mimeType", "size"] };
const schema = {
  type: "object",
  properties: {
    file: { $ref: "#/$defs/file" },
    more: { type: "array", items: { anyOf: [{ type: "string" }, { $ref: "#/$defs/file" }] } },
    bag: { type: "object", properties: { named: { type: "string" } }, additionalProperties: { $ref: "#/$defs/file" } },
    checked: { ...fileInput, "x-mcp-file": { maxSize: 5 }, required: [...fileInput.required, "digest"] },
  },
  $defs: { file: fileInput },
};

interface FileArgument { id: string }
interface Call { args: { file: FileArgument; more: FileArgument[] }; requestState?: string; inputResponses?: Record<string, unknown> }
interface Stored { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }
type Reply = CallToolResult | InputRequiredResult;

async function files(t: TestContext, { settings, tool, storage = () => [200], inputSchema = schema }: { settings: JSONObject; tool: (call: Call) => Reply; storage?: (entry: Stored) => [number, string?]; inputSchema?: Record<string, unknown> }) {
  const calls: Call[] = [];
  const stored: Stored[] = [];
  const callHeaders: IncomingHttpHeaders[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "files", version: "1" }, { capabilities: { extensions: { [EXTENSION]: settings } } });
    server.registerTool("save", { inputSchema: fromJsonSchema(inputSchema) }, async (args, ctx) => {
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
    const { files: client } = bindApps({ name: "script", version: "1" }, { files: { tools: [{ name: "save", inputSchema }] } }, { files: { endpoint, fileOrigins: [origin], authProvider: { token: async () => "secret" }, ...binding } });
    t.after(() => client.close());
    return { save: async (input: Record<string, unknown>, options?: ToolCallOptions) => await client.tools.save(input, options) as CompleteResult<unknown> };
  };
  return { origin, calls, stored, callHeaders, app };
}

const text = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const textOf = (result: CompleteResult<unknown>) => (result.content[0] as { text: string }).text;
const uploadRequired = (uploads: object[], requestState = "state") => ({ resultType: "upload_required", content: [], uploads, requestState }) as unknown as Reply;
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");

type FileInput = { id: string; name?: string; mimeType: string; size: number };
type Json = null | string | Json[] | { [key: string]: Json };
void (({ tools, callTool, startTask }: ToolClient<{ save: { file?: FileInput; more?: Array<string | FileInput>; pair?: [string, FileInput?]; note?: Json } }, {}, {}, {}, {}>, blob: Blob) => {
  tools.save({ file: blob, more: ["note", blob], pair: ["note", blob], note: [{ key: ["value"] }] });
  tools.save({ file: { id: "empty", mimeType: "text/plain", size: 0 } });
  callTool({ name: "save", arguments: { file: blob } });
  startTask({ name: "save", arguments: { file: blob } });
  // @ts-expect-error
  tools.save.prepare({ file: blob });
  // @ts-expect-error
  tools.save({ file: "note" });
  // @ts-expect-error
  tools.save({ pair: [blob, "note"] });
  // @ts-expect-error
  tools.save({ note: blob });
});

test("small files travel inline with their digest when the schema requires it, to an environment-bound server too, and files the server cannot take never leave", { timeout: 10000 }, async t => {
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
  environment(t, { FILES_MCP_URL: `${server.origin}/mcp` });
  const peer = createApps({ name: "app", version: "1" }, { files: { tools: [{ name: "save", inputSchema: schema }] } }).files;
  const sent = await peer.tools.save({ checked: new File(["hi"], "b.txt") }) as CompleteResult<unknown>;
  assert.equal(JSON.parse(textOf(sent)).checked.data, Buffer.from("hi").toString("base64"));
});

test("out-of-band files go to a url target without credentials and a path target with the MCP credential, then the call is retried", { timeout: 10000 }, async t => {
  const routedSchema = { ...schema, properties: { ...schema.properties, bucket: { type: "string", "x-mcp-header": "Bucket" } } };
  const server = await files(t, {
    settings: { upload: {} },
    inputSchema: routedSchema,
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
      { ...target("sizeless.csv", 7), size: "7" },
      { ...target("undigested.csv", 7), digest: { algorithm: "md5", value: "x" } },
    ] }, kept: true } }),
  });
  const result = await server.app().save({});
  assert.deepEqual([EXTENSION in (result._meta ?? {}), result._meta?.kept], [false, true]);
  const [good, long, forged, elsewhere] = result.downloads ?? [];
  assert.deepEqual(result.downloads?.map(({ name, size }) => [name, size]), [["good.csv", 7], ["long.csv", 6], ["forged.csv", 7], ["elsewhere.csv", 7]]);
  const blob = await good.blob();
  assert.deepEqual([await blob.text(), blob.type], ["a,b\n1,2", "text/csv"]);
  await assert.rejects(long.blob());
  await assert.rejects(forged.blob());
  await assert.rejects(elsewhere.blob(), /"elsewhere\.csv" was refused: its target was rejected \(url is not on fileOrigins\)/);
});

test("discovery auth challenges (1001/1002) defer to tools/call elicitation, preserve bound continuations, and honor cancellation and timeout", { timeout: 10000 }, async t => {
  let authorized = false;
  let requestState: string | undefined;
  let stallAfterElicit = false;
  let deferredDiscoverHit = false;
  const elicited: string[] = [];
  let firstArgs: string | undefined;
  let retryArgs: Record<string, { data?: string }> | undefined;
  const server = createServer(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString()) as { id: number; method: string; params?: { arguments?: Record<string, { data?: string }>; inputResponses?: Record<string, unknown> } };
    res.setHeader("content-type", "application/json");
    if (body.method === "server/discover") {
      if (stallAfterElicit) { deferredDiscoverHit = true; return; }
      if (!authorized) {
        res.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: 1002, message: "Let caller act as you" } }));
        return;
      }
      res.writeHead(200).end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { [EXTENSION]: { maxInlineBytes: 1024 } } } },
      }));
      return;
    }
    if (body.method === "tools/call" && !body.params?.inputResponses) {
      firstArgs = JSON.stringify(body.params?.arguments);
      res.writeHead(200).end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "input_required",
          inputRequests: {
            allow: {
              method: "elicitation/create",
              params: { mode: "url", message: "Let caller act as you", url: "https://console.example/delegations", elicitationId: "allow-1" },
            },
          },
          ...(requestState !== undefined && { requestState }),
        },
      }));
      return;
    }
    retryArgs = body.params?.arguments;
    res.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", content: [{ type: "text", text: "done" }] } }));
  });
  const endpoint = await listen(t, server);
  environment(t, { FILES_MCP_URL: endpoint });
  const { files: client } = createApps({ name: "script", version: "1" }, { files: { tools: [{ name: "save", inputSchema: schema }] } });

  // Stateless auth prompt (no requestState): deferred discovery encodes inline bytes after approval.
  const ok = await client.tools.save(
    { file: new Blob(["hello"], { type: "text/plain" }) },
    { elicit: params => { if (params.mode === "url") elicited.push(params.url); authorized = true; return { action: "accept" }; } },
  ) as CompleteResult<unknown>;
  assert.equal(textOf(ok), "done");
  assert.deepEqual(elicited, ["https://console.example/delegations"]);
  assert.equal(retryArgs?.file?.data, Buffer.from("hello").toString("base64"));

  // Stateful continuation (requestState present): arguments remain unchanged.
  authorized = false;
  requestState = "bound-state";
  await client.tools.save(
    { file: new Blob(["hello"], { type: "text/plain" }) },
    { elicit: () => { authorized = true; return { action: "accept" }; } },
  );
  assert.equal(JSON.stringify(retryArgs), firstArgs);

  // Abort during elicitation rejects without starting deferred discovery.
  authorized = false;
  requestState = undefined;
  const controller = new AbortController();
  await assert.rejects(
    client.tools.save(
      { file: new Blob(["hello"], { type: "text/plain" }) },
      { signal: controller.signal, elicit: () => { stallAfterElicit = true; controller.abort(new Error("cancelled")); return { action: "cancel" }; } },
    ),
    /cancelled/,
  );
  assert.equal(deferredDiscoverHit, false);

  // Stalled deferred discovery honors the caller's timeout.
  authorized = false;
  stallAfterElicit = false;
  await assert.rejects(
    client.tools.save(
      { file: new Blob(["hello"], { type: "text/plain" }) },
      { timeout: 150, elicit: () => { stallAfterElicit = true; return { action: "accept" }; } },
    ),
    /timed out/i,
  );
  assert.equal(deferredDiscoverHit, true);
});
