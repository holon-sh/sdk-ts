// After npm run build:
//   node tests/file-schema.bench.ts [path to a previously built files.client.js]
// Place the comparison module beside the current dist/ext/files.client.js so its imports resolve.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EXTENSION } from "holon-sh/ext/files";
import { prepare } from "../packages/node/dist/ext/files.client.js";

type Json = Record<string, unknown>;
type Shape = "chain" | "alternatives" | "object";
const connection = {
  resolved: { endpoint: "https://example.com/mcp" },
  capabilities: async () => ({ extensions: { [EXTENSION]: { maxInlineBytes: 64 } } }),
};

function workload(shape: Shape, size: number, count = false) {
  const work = { schemaVisits: 0, propertiesReads: 0, propertyLookups: 0 };
  const schema = (value: Json) => count ? new Proxy(value, {
    get(target, key, receiver) {
      if (key === "anyOf") work.schemaVisits++;
      if (key === "properties") work.propertiesReads++;
      return Reflect.get(target, key, receiver);
    },
  }) : value;
  const properties = (value: Json) => count ? new Proxy(value, {
    get(target, key, receiver) {
      work.propertyLookups++;
      return Reflect.get(target, key, receiver);
    },
  }) : value;
  const file = new File(["report"], "report.txt", { type: "text/plain" });
  const marker = schema({ "x-mcp-file": { maxSize: 64 } });
  const args: Json = { file };
  let root: Json;
  if (shape === "chain") {
    const defs: Json = {};
    for (let i = 0; i < size; i++) {
      defs[`document${i}`] = i === size - 1 ? marker : schema({ $ref: `#/$defs/document${i + 1}` });
    }
    root = schema({ properties: properties({ file: schema({ $ref: "#/$defs/document0" }) }), $defs: defs });
    args.title = "Quarterly report";
  } else if (shape === "alternatives") {
    const alternatives = [];
    for (let i = 0; i < size - 1; i++) {
      const key = `option${i}`;
      alternatives.push(schema({ properties: properties({ [key]: schema({ type: "string" }) }) }));
      if (i % 2 === 0) args[key] = "enabled";
    }
    alternatives.push(schema({ properties: properties({ file: marker }) }));
    root = schema({ anyOf: alternatives });
  } else {
    const fields: Json = { file: marker, title: schema({ type: "string" }) };
    for (let i = 0; i < size - 2; i++) fields[`option${i}`] = schema({ type: "string" });
    root = schema({ properties: properties(fields) });
    args.title = "Quarterly report";
  }
  return { args, file, root, work };
}

type Workload = ReturnType<typeof workload>;
type Result = Awaited<ReturnType<typeof prepare>>;
type Sample = { wall: number; cpu: number };

function verify(result: Result, { args, file }: Workload) {
  const [attachment] = result.files.values();
  assert.ok(attachment);
  assert.equal(result.files.size, 1);
  assert.equal(result.files.get(attachment.input.id), attachment);
  assert.equal(attachment.blob, file);
  assert.equal(result.arguments?.file, attachment.input);
  assert.match(attachment.input.id, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
  assert.deepEqual({ ...result.arguments, file: { ...attachment.input, id: "<uuid>" } }, {
    ...args,
    file: { id: "<uuid>", name: "report.txt", mimeType: "text/plain", size: 6, data: "cmVwb3J0" },
  });
}

async function sample(implementation: typeof prepare, input: Workload, iterations: number): Promise<Sample> {
  const results: Result[] = [];
  const options = { label: "bench.save", connection, schema: async () => input.root };
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  for (let i = 0; i < iterations; i++) {
    results.push(await implementation(input.args, options));
  }
  const wall = (performance.now() - wallStart) * 1000 / iterations;
  const { user, system } = process.cpuUsage(cpuStart);
  for (const result of results) verify(result, input);
  return { wall, cpu: (user + system) / iterations };
}

function summary(samples: number[]) {
  samples.sort((a, b) => a - b);
  return `${samples[Math.floor(samples.length / 2)].toFixed(1)} (${samples[0].toFixed(1)}–${samples.at(-1)?.toFixed(1)})`;
}

const implementations: { name: string; prepare: typeof prepare; samples: Sample[] }[] = [{ name: "current", prepare, samples: [] }];
const comparison = process.argv[2];
if (comparison) {
  const baseline: { prepare: typeof prepare } = await import(pathToFileURL(resolve(comparison)).href);
  implementations.unshift({ name: "baseline", prepare: baseline.prepare, samples: [] });
}

console.log(`Node ${process.version}. Seven trials per workload and build. Wall and process CPU medians in µs/call (range).`);
const rows = [];
for (const shape of ["chain", "alternatives", "object"] satisfies Shape[]) {
  for (const [size, iterations] of [[16, 140], [64, 70], [256, 30]]) {
    const input = workload(shape, size);
    for (const impl of implementations) {
      impl.samples.length = 0;
      await sample(impl.prepare, input, iterations);
    }
    for (let trial = 0; trial < 7; trial++) {
      const order = trial % 2 === 0 ? implementations : implementations.toReversed();
      for (const impl of order) impl.samples.push(await sample(impl.prepare, input, iterations));
    }
    for (const impl of implementations) {
      const counted = workload(shape, size, true);
      await sample(impl.prepare, counted, 1);
      rows.push({
        shape, size, build: impl.name, iterations,
        wall: summary(impl.samples.map(result => result.wall)),
        cpu: summary(impl.samples.map(result => result.cpu)),
        ...counted.work,
      });
    }
  }
}
console.table(rows);
