// npm run build && node benchmarks/files.mjs 8 32 96
// HOLON_BENCH_RUNTIME can point to a different built runtime.js for comparison.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";

const { createApps } = await import(process.env.HOLON_BENCH_RUNTIME ?? "holon-sh/runtime");
const extension = "io.modelcontextprotocol/files";
const KiB = 1024;
const MiB = KiB * KiB;
const inline = Buffer.alloc(KiB, 42);
const digest = data => createHash("sha256").update(data).digest("base64url");
const schema = {
  type: "object",
  required: ["attachments"],
  properties: {
    attachments: {
      type: "array",
      items: {
        type: "object",
        "x-mcp-file": { maxSize: 2 * MiB },
        required: ["id", "name", "mimeType", "size", "digest"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          mimeType: { type: "string" },
          size: { type: "integer" },
          digest: { type: "object" },
          data: { type: "string" },
        },
      },
    },
  },
};

async function run(count) {
  let activeDigests = 0;
  let peakDigests = 0;
  let digestChunkBytes = 0;
  let peakDigestChunkBytes = 0;
  class MeasuredFile extends File {
    stream() {
      const stream = super.stream();
      const iterate = stream[Symbol.asyncIterator].bind(stream);
      stream[Symbol.asyncIterator] = async function* () {
        peakDigests = Math.max(peakDigests, ++activeDigests);
        try {
          for await (const chunk of iterate()) {
            digestChunkBytes += chunk.byteLength;
            peakDigestChunkBytes = Math.max(peakDigestChunkBytes, digestChunkBytes);
            try {
              yield chunk;
            } finally {
              digestChunkBytes -= chunk.byteLength;
            }
          }
        } finally {
          activeDigests--;
        }
      };
      return stream;
    }
  }

  const expected = [inline, ...Array.from({ length: count }, (_, i) =>
    Buffer.alloc([512 * KiB, MiB, 2 * MiB][i % 3], i + 1),
  )].map((data, i) => ({
    name: `file-${i}.bin`,
    size: data.length,
    hash: digest(data),
    file: new MeasuredFile([data], `file-${i}.bin`),
  }));
  const uploaded = new Map();
  const errors = [];
  let requests = 0;
  let sent;
  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: "files-bench", version: "1" }, {
      capabilities: { extensions: { [extension]: { maxInlineBytes: inline.length, upload: {} } } },
    });
    server.registerTool("save", { inputSchema: fromJsonSchema(schema) }, async ({ attachments }, ctx) => {
      requests++;
      if (ctx.mcpReq.requestState() === "uploaded") {
        assert.deepEqual(attachments, sent);
        assert.equal(uploaded.size, count);
        return { content: [{ type: "text", text: "saved" }] };
      }
      assert.equal(requests, 1);
      sent = attachments;
      return {
        resultType: "upload_required", content: [], requestState: "uploaded",
        uploads: attachments.slice(1).map(({ id }, i) => ({ fileId: id, path: `/upload/${i + 1}`, credentials: "omit" })),
      };
    });
    return server;
  }, { legacy: "reject" });
  const dispatch = toNodeHandler(mcp);
  const http = createServer(async (req, res) => {
    try {
      if (req.url === "/mcp") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        await dispatch(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined);
        return;
      }
      const index = Number(req.url.slice("/mcp/upload/".length));
      assert.equal(req.url, `/mcp/upload/${index}`);
      assert.equal(req.method, "PUT");
      assert.ok(index > 0 && index <= count && !uploaded.has(index));
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of req) {
        size += chunk.byteLength;
        hash.update(chunk);
      }
      uploaded.set(index, { size, hash: hash.digest("base64url") });
      res.writeHead(204).end();
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });

  let activeUploads = 0;
  let peakUploads = 0;
  let uploadFailures = 0;
  const trackedFetch = async (url, init) => {
    if (!String(url).includes("/mcp/upload/")) return fetch(url, init);
    peakUploads = Math.max(peakUploads, ++activeUploads);
    try {
      const response = await fetch(url, init);
      if (!response.ok) uploadFailures++;
      return response;
    } catch (error) {
      uploadFailures++;
      throw error;
    } finally {
      activeUploads--;
    }
  };

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const endpoint = `http://127.0.0.1:${http.address().port}/mcp`;
  let client;
  try {
    const started = performance.now();
    client = createApps({ name: "bench", version: "1" }, { files: { tools: [{ name: "save", inputSchema: schema }] } }, {
      files: { endpoint, fetch: trackedFetch },
    }).files;
    const result = await client.tools.save({ attachments: expected.map(({ file }) => file) }, { signal: AbortSignal.timeout(30_000) });
    const milliseconds = performance.now() - started;

    assert.deepEqual(errors, []);
    assert.equal(uploadFailures, 0);
    assert.equal(requests, 2);
    assert.deepEqual(result.content, [{ type: "text", text: "saved" }]);
    assert.equal(new Set(sent.map(({ id }) => id)).size, expected.length);
    assert.equal(sent.length, expected.length);
    for (const [i, { name, size, hash }] of expected.entries()) {
      const attachment = sent[i];
      assert.deepEqual({ ...attachment, id: typeof attachment.id }, {
        id: "string", name, size, mimeType: "application/octet-stream", digest: { algorithm: "sha-256", value: hash },
        ...(i === 0 && { data: inline.toString("base64") }),
      });
      if (i > 0) assert.deepEqual(uploaded.get(i), { size, hash });
    }
    assert.equal(activeDigests + digestChunkBytes + activeUploads, 0);
    const bytes = expected.slice(1).reduce((total, { size }) => total + size, 0);
    console.log(JSON.stringify({
      count, bytes, milliseconds, MiBPerSecond: bytes / MiB / (milliseconds / 1000),
      peakDigests, peakDigestChunkBytes, peakUploads, uploadFailures,
    }));
  } finally {
    await client?.close();
    await mcp.close();
    http.closeAllConnections();
    await http[Symbol.asyncDispose]();
  }
}

const counts = process.argv.slice(2).map(Number);
for (const count of counts.length ? counts : [8, 32, 96]) {
  assert.ok(Number.isInteger(count) && count > 0 && count <= 96, "provide a file count between 1 and 96");
  await run(count);
}
