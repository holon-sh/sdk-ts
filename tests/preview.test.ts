import { test } from "node:test";
import assert from "node:assert/strict";
import { servePage } from "./helpers.ts";

const png = (width: number, height: number) => {
  const header = Buffer.from("89504e470d0a1a0a0000000d4948445200000000000000000000", "hex");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
};
const tags = (pairs: string[][]) => pairs.map(([name, content]) => `<meta ${name!.startsWith("og:") ? "property" : "name"}="${name}" content="${content}">`).join("");
const about = '<title>Board</title><meta name="description" content="Draw &amp; &quot;share&quot;">';
const text = [["og:type", "website"], ["og:title", "Board"], ["og:description", "Draw &#38; &#34;share&#34;"], ["og:url", "https://board.example/board/docs/"]];
const image = [["og:image", "https://board.example/board/og.png"], ["og:image:width", "1200"], ["og:image:height", "630"]];

test("a page gets the link preview tags it lacks for its og.png and og.mp4, first in its head, and X's player page", async t => {
  const cases: { name: string; files: Record<string, string | Uint8Array>; page: (head: string) => string; added: string[][]; player: number }[] = [
    {
      name: "image and video",
      files: { "og.png": png(1200, 630), "og.mp4": "video" },
      page: head => `<?xml version=1.0?><!doctype html><!-- <head> --><html lang="en"><head>${head}${about}<script>const end = "</head>";</script></head><body></body></html>`,
      added: [
        ...text, ...image,
        ["og:video", "https://board.example/board/og.mp4"], ["og:video:type", "video/mp4"],
        ["twitter:card", "player"],
        ["twitter:player", "https://board.example/board/og-player.html"], ["twitter:player:width", "1200"], ["twitter:player:height", "630"],
        ["twitter:player:stream", "https://board.example/board/og.mp4"], ["twitter:player:stream:content_type", "video/mp4"],
      ],
      player: 200,
    },
    {
      name: "image only, in a head without tags of its own",
      files: { "og.png": png(1200, 630) },
      page: head => `<!doctype html><html>${head}${about}<p>Draw</p></html>`,
      added: [...text, ...image, ["twitter:card", "summary_large_image"]],
      player: 404,
    },
    {
      name: "the page's own title, and its own image instead of any media",
      files: { "og.png": png(1200, 630), "og.mp4": "video" },
      page: head => `<head>${head}${about}${tags([["og:title", "Mine"], ["og:image", "https://cdn.example/mine.png"]])}</head>`,
      added: [["og:type", "website"], text[2]!, text[3]!, ["twitter:card", "summary_large_image"]],
      player: 200,
    },
    { name: "no image", files: { "og.mp4": "video" }, page: head => `<head>${head}${about}</head>`, added: [], player: 404 },
  ];
  for (const { name, files, page, added, player } of cases) {
    const origin = await servePage(t, { "docs/index.html": page(""), ...files });
    const response = await fetch(`${origin}/docs/`, { headers: { "x-forwarded-proto": "https, http", "x-forwarded-host": "board.example, gateway.internal", "x-forwarded-prefix": "/board/" } });
    assert.equal(await response.text(), page(tags(added)), name);
    assert.equal((await fetch(`${origin}/og-player.html`)).status, player, name);
  }
});
