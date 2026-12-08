import { createRequire } from "node:module";
import TurndownService from "turndown";

/**
 * Markdown's media type with the charset that [RFC 7763 §2] requires.
 *
 * [RFC 7763 §2]: https://www.rfc-editor.org/rfc/rfc7763.html#section-2
 */
export const markdownType = "text/markdown; charset=utf-8";

/**
 * Whether a request's [Accept] prefers Markdown to HTML, by the quality of each one's most specific range, with a tie
 * going to Markdown only when the field names it. A range whose weight is not a [qvalue] is dropped.
 *
 * [Accept]: https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.1
 * [qvalue]: https://www.rfc-editor.org/rfc/rfc9110.html#section-12.4.2
 */
export function prefersMarkdown(accept = ""): boolean {
  const ranges = new Map<string, number>();
  for (const range of accept.toLowerCase().split(",")) {
    const [type = "", ...parameters] = range.split(";").map(ows);
    const q = parameters.find(parameter => parameter.startsWith("q="))?.slice("q=".length) ?? "1";
    if (!ranges.has(type) && /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(q)) ranges.set(type, Number(q));
  }
  const wildcard = ranges.get("text/*") ?? ranges.get("*/*") ?? 0;
  const named = ranges.get("text/markdown");
  const markdown = named ?? wildcard;
  const html = ranges.get("text/html") ?? wildcard;
  return markdown > 0 && (markdown > html || (markdown === html && named !== undefined));
}

/**
 * A value without the [optional whitespace] around it.
 *
 * [optional whitespace]: https://www.rfc-editor.org/rfc/rfc9110.html#section-5.6.3
 */
function ows(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === " " || value[start] === "\t")) start++;
  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) end--;
  return value.slice(start, end);
}

interface Element {
  remove(): void;
  getAttribute(name: string): string | null;
}
interface Document {
  title: string;
  body: Element | null;
  querySelector(selector: string): Element | null;
  querySelectorAll(selector: string): Element[];
}
const domino: { createDocument(html: string): Document } = createRequire(import.meta.url)("@mixmark-io/domino");
export const createDocument: (html: string) => Document = domino.createDocument;

const turndown = new TurndownService({ headingStyle: "atx" }).addRule("pre", {
  filter: "pre",
  replacement: (_, { textContent }) => {
    const fence = "`".repeat(textContent.match(/`+/g)?.reduce((length, run) => Math.max(length, run.length + 1), 3) ?? 3);
    return `\n\n${fence}\n${textContent}\n${fence}\n\n`;
  },
});

/**
 * A page's Markdown: its [main] element, or else its body, without the elements a reader is not shown.
 *
 * [main]: https://html.spec.whatwg.org/multipage/grouping-content.html#the-main-element
 */
export function markdown(html: string): string {
  const document = createDocument(html);
  for (const element of document.querySelectorAll('script, style, template, noscript, [hidden], [aria-hidden="true"]')) element.remove();
  return `${turndown.turndown(document.querySelector("main") ?? document.body ?? "")}\n`;
}
