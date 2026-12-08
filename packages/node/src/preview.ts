import { open } from "node:fs/promises";
import { createDocument } from "./markdown.js";

/** The media at the root of a page's directory that link previews show. */
export interface Media {
  width: number;
  height: number;
  video: boolean;
}

/**
 * og.png's size, from its [IHDR] chunk, and whether og.mp4 is beside it.
 *
 * [IHDR]: https://www.w3.org/TR/png-3/#11IHDR
 */
export async function media(png: string, video: boolean): Promise<Media> {
  const file = await open(png);
  const { buffer } = await file.read(Buffer.alloc(24), 0, 24, 0).finally(() => file.close());
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), video };
}

// Whitespace, comments, declarations such as the doctype, and the html and head start tags: where a head's content begins, the head start tag
// being optional (https://html.spec.whatwg.org/multipage/semantics.html#the-head-element).
const prolog = /^\uFEFF?(?:\s+|<!--[\s\S]*?-->|<[!?][^>]*>|<(?:html|head)(?:\s+[^\s/>=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s*\/?>)*/i;
const ownMedia = ["og:image", "og:image:url", "og:video", "og:video:url", "twitter:image", "twitter:player"];

/**
 * A page with the [Open Graph] and [X card] tags it lacks for its og.png and og.mp4, first in its head. A tag the page has
 * keeps its [structured properties] too, and a page that names its own image or video gets no media tags. X reads the
 * image from og:image.
 *
 * [Open Graph]: https://ogp.me/
 * [X card]: https://developer.x.com/en/docs/x-for-websites/cards/overview/markup
 * [structured properties]: https://ogp.me/#structured
 */
export function withPreview(html: string, base: string, path: string, { width, height, video }: Media): string {
  const document = createDocument(html);
  const has = new Set(Array.from(document.querySelectorAll("meta"), meta => (meta.getAttribute("property") ?? meta.getAttribute("name") ?? "").toLowerCase()));
  const own = ownMedia.some(name => has.has(name));
  const player = video && !own;
  const groups: [string, string][][] = [
    [["og:type", "website"]],
    [["og:title", document.title]],
    [["og:description", document.querySelector('meta[name="description"]')?.getAttribute("content") ?? ""]],
    [["og:url", base + path]],
    own ? [] : [["og:image", `${base}/og.png`], ["og:image:width", String(width)], ["og:image:height", String(height)]],
    player ? [["og:video", `${base}/og.mp4`], ["og:video:type", "video/mp4"]] : [],
    [["twitter:card", player ? "player" : "summary_large_image"]],
    player ? [["twitter:player", `${base}/og-player.html`], ["twitter:player:width", String(width)], ["twitter:player:height", String(height)], ["twitter:player:stream", `${base}/og.mp4`], ["twitter:player:stream:content_type", "video/mp4"]] : [],
  ];
  const tags = groups
    .filter(([first]) => first && first[1] && !has.has(first[0]))
    .flat()
    .map(([name, content]) => `<meta ${name.startsWith("og:") ? "property" : "name"}="${name}" content="${escape(content)}">`);
  const at = prolog.exec(html)![0].length;
  return html.slice(0, at) + tags.join("") + html.slice(at);
}

const escape = (value: string) => value.replace(/[&"<]/g, character => `&#${character.charCodeAt(0)};`);

/**
 * The page an [X player card] embeds: og.mp4, muted and looping, over og.png.
 *
 * [X player card]: https://developer.x.com/en/docs/x-for-websites/cards/overview/player-card
 */
export const player =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Player</title><style>html,body{height:100%;margin:0;overflow:hidden;background:#000}video{display:block;width:100%;height:100%;object-fit:cover}</style></head><body><video src="og.mp4" poster="og.png" autoplay muted loop playsinline></video></body></html>\n';
