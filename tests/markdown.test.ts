import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "holon-sh/serve";
import { temporary } from "./helpers.ts";

const markdownType = "text/markdown; charset=utf-8; variant=GFM";

async function start(t: TestContext, files: Record<string, string>) {
  const root = temporary(t);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const saved = process.env;
  process.env = { ...saved, PORT: "0" };
  const server = await serve({ default: { fetch: () => Promise.resolve(new Response(null, { status: 202 })) }, frontend: pathToFileURL(`${root}/`) }).finally(() => { process.env = saved; });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (path: string, accept?: string) => {
    const response = await fetch(origin + path, { headers: accept === undefined ? {} : { accept } });
    const header = (name: string) => response.headers.get(name) ?? undefined;
    return { status: response.status, type: header("content-type"), vary: header("vary"), link: header("link"), body: await response.text() };
  };
}

test("a page converts to Markdown by the same rules in every Holon SDK", async t => {
  const cases: Array<{ rule: string; html: string; markdown: string }> = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/markdown.json"), "utf8"));
  const code = "`a".repeat(150_000);
  cases.push({ rule: "A long code block keeps its content", html: `<pre>${code}</pre>`, markdown: `\`\`\`\n${code}\n\`\`\`\n` });
  const get = await start(t, Object.fromEntries(cases.map(({ html }, at) => [`${at}.html`, html])));
  for (const [at, { rule, markdown }] of cases.entries()) assert.deepEqual((await get(`/${at}.html.md`)).body, markdown, rule);
});

test("a request gets a page's Markdown when its Accept prefers Markdown to HTML", async t => {
  const get = await start(t, { "index.html": "<h1>Home</h1>", "index.md/index.html": "<h1>Other</h1>" });
  const cases = [
    ["text/markdown", markdownType],
    ["*/*", "text/html; charset=utf-8"],
    ["text/html, text/markdown", markdownType],
    ["text/html, text/markdown;q=0.5", "text/html; charset=utf-8"],
    ["text/markdown;q=0", "text/html; charset=utf-8"],
    ["text/html;q=0, text/*;q=0.4, */*;q=0.8", markdownType],
    ["text/html;q=0.4, text/markdown;q=1.1", "text/html; charset=utf-8"],
  ] as const;
  for (const [accept, type] of cases) {
    const response = await get("/", accept);
    assert.deepEqual([response.type, response.vary], [type, "Accept"], accept);
  }
});

test("an HTML page links to its Markdown twin, which a .md path serves, and an app's own .md file is its twin", async t => {
  const get = await start(t, {
    "index.html": "<h1>Home</h1>",
    "docs/index.html": "<h1>Docs</h1>",
    "about.html": "<h1>About</h1>",
    "guide/index.html": "<h1>Guide</h1>",
    "guide/index.md": "# Written\n",
    "data.txt": "text",
  });
  const twins = [
    ["/", "<./index.md>", "/index.md", "# Home\n"],
    ["/docs", "<./docs/index.md>", "/docs/index.md", "# Docs\n"],
    ["/docs/", "<./index.md>", "/docs/index.md", "# Docs\n"],
    ["/about.html", "<./about.html.md>", "/about.html.md", "# About\n"],
  ] as const;
  for (const [page, reference, twin, markdown] of twins) {
    assert.equal((await get(page, "text/html")).link, `${reference}; rel="alternate"; type="text/markdown"`, page);
    const { status, type, body } = await get(twin);
    assert.deepEqual({ status, type, body }, { status: 200, type: markdownType, body: markdown }, twin);
  }
  for (const path of ["/guide/", "/guide/index.md"]) {
    const { type, body } = await get(path, "text/markdown");
    assert.deepEqual({ type, body }, { type: "text/markdown; charset=utf-8", body: "# Written\n" }, path);
  }
  for (const path of ["/docs.md", "/data.txt.md"]) assert.equal((await get(path)).status, 404, path);
  assert.equal((await get("/data.txt", "text/markdown")).type, "text/plain; charset=utf-8");
});

test("a 404 explains itself in Markdown to a request that prefers it, with a relative link to the home page's Markdown", async t => {
  const withHome = await start(t, { "index.html": "<h1>Home</h1>" });
  const withoutHome = await start(t, { "about.html": "<h1>About</h1>" });
  const cases = [
    [withHome, "/a/b/missing", "text/markdown", markdownType, "(../../index.md)"],
    [withHome, "/missing", "text/markdown", markdownType, "(./index.md)"],
    [withoutHome, "/missing", "text/markdown", markdownType, undefined],
    [withHome, "/missing", "text/html", undefined, undefined],
  ] as const;
  for (const [get, path, accept, type, home] of cases) {
    const response = await get(path, accept);
    assert.deepEqual([response.status, response.type, response.vary], [404, type, "Accept"], `${path} ${accept}`);
    assert.equal(home === undefined ? !response.body.includes("index.md") : response.body.includes(home), true, `${path} ${accept}`);
  }
});
