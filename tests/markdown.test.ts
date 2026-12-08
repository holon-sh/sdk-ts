import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { servePage } from "./helpers.ts";

const markdownType = "text/markdown; charset=utf-8";

async function start(t: TestContext, files: Record<string, string>) {
  const origin = await servePage(t, files);
  return async (path: string, accept?: string) => {
    const response = await fetch(origin + path, { headers: accept === undefined ? {} : { accept } });
    const header = (name: string) => response.headers.get(name) ?? undefined;
    return { status: response.status, type: header("content-type"), vary: header("vary"), link: header("link"), body: await response.text() };
  };
}

test("a page's Markdown is what its main element shows a reader", async t => {
  const get = await start(t, {
    "index.html": '<main hidden>Old</main><nav>Menu</nav><main><h1>Home</h1><p hidden>Draft</p><span aria-hidden="true">✓</span><pre>a\n```\n  b<span hidden>c</span></pre><h2>Next</h2><script>run()</script></main>',
  });
  assert.equal((await get("/index.md")).body, "# Home\n\n````\na\n```\n  b\n````\n\n## Next\n");
  const blank = await start(t, { "index.html": "<body hidden>Draft</body>" });
  assert.deepEqual([(await blank("/index.md")).status, (await blank("/index.md")).body], [200, "\n"]);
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
