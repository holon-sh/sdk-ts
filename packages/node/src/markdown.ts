import { defaultTreeAdapter, parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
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

const turndown = new TurndownService({ headingStyle: "atx" }).addRule("pre", {
  filter: "pre",
  replacement: (_, node) => `\n\n\`\`\`\n${node.textContent}\n\`\`\`\n\n`,
});

const unshown = new Set(["script", "style", "template", "noscript"]);

/**
 * A page's Markdown: its [main] element, or else its body, without the elements a reader is not shown.
 *
 * [main]: https://html.spec.whatwg.org/multipage/grouping-content.html#the-main-element
 */
export function markdown(html: string): string {
  const document = parse(html);
  prune(document);
  const root = find(document, "main") ?? find(document, "body");
  return `${root ? turndown.turndown(serializeOuter(root)) : ""}\n`;
}

function prune(node: DefaultTreeAdapterTypes.ParentNode): void {
  for (const child of [...node.childNodes]) {
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    const shown = !unshown.has(child.tagName) && !child.attrs.some(({ name, value }) => name === "hidden" || (name === "aria-hidden" && value === "true"));
    if (shown) prune(child);
    else defaultTreeAdapter.detachNode(child);
  }
}

function find(node: DefaultTreeAdapterTypes.ParentNode, tagName: string): DefaultTreeAdapterTypes.Element | undefined {
  for (const child of node.childNodes) {
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    if (child.tagName === tagName) return child;
    const found = find(child, tagName);
    if (found) return found;
  }
  return undefined;
}
