// Run npm run build, then node benchmarks/file-origins.mjs [baseline-files.client.js].
// For a comparison, pass files.client.js from a baseline build with its package imports intact.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { upload as current } from "../packages/node/dist/ext/files.client.js";

const versions = [{ name: "current", upload: current }];
if (process.argv[2]) {
  const { upload } = await import(pathToFileURL(resolve(process.argv[2])));
  versions.unshift({ name: "baseline", upload });
}

const samples = 7;
const workloads = [
  { targets: 1, origins: 1, batches: 500 },
  { targets: 8, origins: 8, batches: 200 },
  { targets: 32, origins: 8, batches: 100 },
  { targets: 32, origins: 32, batches: 60 },
  { targets: 128, origins: 32, batches: 32 },
  { targets: 128, origins: 128, batches: 16 },
  { targets: 512, origins: 128, batches: 8 },
];

function fixture(targets, origins) {
  const files = new Map();
  const blob = new Blob(["x"]);
  const fileOrigins = Array.from({ length: origins }, (_, i) => `HTTPS://STORAGE-${i}.example:443/bucket`);
  const connection = { resolved: { endpoint: "https://mcp.example/tools", fileOrigins } };
  const uploads = Array.from({ length: targets }, (_, i) => {
    const id = `file-${i}`;
    files.set(id, { blob, input: { id, name: id, size: 1, mimeType: "application/octet-stream" } });
    return { fileId: id, url: `https://storage-${i % origins}.example/${id}`, credentials: "omit" };
  });
  const last = uploads.at(-1);
  const accepted = { requestState: "state", uploads };
  // The last target reaches the origin check and fails, so timing includes all validation and no transfers.
  const rejected = { ...accepted, uploads: [...uploads.slice(0, -1), { ...last, url: "https://unlisted.example/file" }] };
  const error = { message: `files.save: the upload target for "${last.fileId}" was rejected (url is not on fileOrigins); the tool did not run.` };
  return { files, connection, accepted, rejected, error };
}

async function measure(upload, { files, connection, rejected, error }, batches) {
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < batches; i++) {
    await assert.rejects(upload(rejected, files, connection, undefined, "files.save"), error);
  }
  const elapsed = performance.now() - start;
  const { system, user } = process.cpuUsage(cpuStart);
  return { wall: elapsed / batches, cpu: (system + user) / 1000 / batches };
}

async function countParses(upload, input) {
  const URL = globalThis.URL;
  const origins = new Set(input.connection.resolved.fileOrigins);
  const targets = new Set(input.rejected.uploads.map(({ url }) => url));
  let originParses = 0;
  let targetParses = 0;
  globalThis.URL = class extends URL {
    constructor(value, ...rest) {
      if (origins.has(value)) originParses++;
      if (targets.has(value)) targetParses++;
      super(value, ...rest);
    }
  };
  try {
    await measure(upload, input, 1);
  } finally {
    globalThis.URL = URL;
  }
  assert.equal(targetParses, targets.size);
  return originParses;
}

function summarize(values) {
  values.sort((a, b) => a - b);
  const median = values[Math.floor(values.length / 2)].toFixed(3);
  return `${median} (${values[0].toFixed(3)}–${values.at(-1).toFixed(3)})`;
}

const fetch = globalThis.fetch;
const sent = [];
globalThis.fetch = async (url, { method, body, credentials, redirect }) => {
  sent.push({ url, method, body, credentials, redirect });
  return new Response(null, { status: 204 });
};
try {
  const results = [];
  for (const { targets, origins, batches } of workloads) {
    const input = fixture(targets, origins);
    const runs = versions.map(version => ({ ...version, times: [], originParses: 0 }));
    for (const run of runs) {
      assert.equal(await run.upload(input.accepted, input.files, input.connection, undefined, "files.save"), "state");
      const transfers = await Promise.all(sent.splice(0).map(async ({ url, method, body, credentials, redirect }) =>
        [url, method, await body.text(), credentials, redirect]));
      assert.deepEqual(transfers, input.accepted.uploads.map(({ url }) => [url, "PUT", "x", "omit", "error"]));
      run.originParses = await countParses(run.upload, input);
      await measure(run.upload, input, batches);
    }
    for (let sample = 0; sample < samples; sample++) {
      for (const run of runs) run.times.push(await measure(run.upload, input, batches));
    }
    assert.equal(sent.length, 0);
    for (const { name, originParses, times } of runs) {
      results.push({
        version: name, targets, origins, batches, originParses,
        "wall ms": summarize(times.map(({ wall }) => wall)),
        "CPU ms": summarize(times.map(({ cpu }) => cpu)),
      });
    }
  }
  console.log(`Node ${process.version}, ${samples} samples per version and workload, median (range) milliseconds per batch`);
  console.table(results);
} finally {
  globalThis.fetch = fetch;
}
