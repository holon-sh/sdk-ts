import { parse, type DefaultTreeAdapterTypes } from "parse5";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/**
 * Markdown's media type with the charset that [RFC 7763 §2] requires, and the type of a converted page, whose tables are
 * GitHub Flavored Markdown's ([RFC 7764 §3.2]).
 *
 * [RFC 7763 §2]: https://www.rfc-editor.org/rfc/rfc7763.html#section-2
 * [RFC 7764 §3.2]: https://www.rfc-editor.org/rfc/rfc7764.html#section-3.2
 */
export const markdownType = "text/markdown; charset=utf-8";
export const convertedType: string = `${markdownType}; variant=GFM`;

/**
 * Whether a request's [Accept] prefers Markdown to HTML, by the quality of each one's most specific range, with a tie
 * going to Markdown only when the field names it. A range whose weight is not a [qvalue] is dropped.
 *
 * [Accept]: https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.1
 * [qvalue]: https://www.rfc-editor.org/rfc/rfc9110.html#section-12.4.2
 */
export function prefersMarkdown(accept = ""): boolean {
  const ranges = accept.split(",").flatMap(range => {
    const [type = "", ...parameters] = range.split(";").map(part => ows(part).toLowerCase());
    const q = parameters.find(parameter => parameter.startsWith("q="))?.slice("q=".length) ?? "1";
    return /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(q) ? [{ type, q: Number(q) }] : [];
  });
  const quality = (type: string) => {
    const [major] = type.split("/");
    const range = [type, `${major}/*`, "*/*"].map(name => ranges.find(range => range.type === name)).find(Boolean);
    return { q: range?.q ?? 0, named: range?.type === type };
  };
  const markdown = quality("text/markdown");
  const html = quality("text/html");
  return markdown.q > 0 && (markdown.q > html.q || (markdown.q === html.q && markdown.named));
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

export function markdown(html: string): string {
  const document = parse(html);
  const head = find(document, element => element.tagName === "head");
  const meta = [
    ["title", head && find(head, element => element.tagName === "title"), (element: Element) => collapse(text(element))],
    ["description", head && find(head, element => element.tagName === "meta" && attribute(element, "name")?.toLowerCase() === "description"), (element: Element) => attribute(element, "content") ?? ""],
    ["canonical", head && find(head, element => element.tagName === "link" && tokens(element, "rel").includes("canonical")), (element: Element) => attribute(element, "href") ?? ""],
  ] as const;
  const fields = meta.flatMap(([name, element, value]) => (element ? [`${name}: ${JSON.stringify(value(element))}`] : []));
  const root = find(document, element => element.tagName === "main" && rendered(element)) ?? find(document, element => element.tagName === "body");
  const body = root ? blocks(root).join("\n\n") : "";
  return [fields.length ? `---\n${fields.join("\n")}\n---` : "", body].filter(Boolean).join("\n\n") + "\n";
}

const skipped = new Set(["head", "script", "style", "template", "noscript", "svg", "math", "canvas", "iframe", "object", "embed", "audio", "video", "input", "select", "textarea"]);
const containers = new Set(["address", "article", "aside", "body", "details", "div", "dl", "dd", "dt", "fieldset", "figcaption", "figure", "footer", "form", "header", "hgroup", "li", "main", "menu", "nav", "search", "section", "summary"]);

function block(name: string): boolean {
  return containers.has(name) || ["p", "hr", "pre", "blockquote", "ul", "ol", "table", "tr"].includes(name) || /^h[1-6]$/.test(name);
}

function words(node: Node): string {
  return node.nodeName === "#text" && "value" in node ? escape(node.value.replace(/[ \t\n\f\r]+/g, " ")) : "";
}

function children(node: Node): Node[] {
  return "childNodes" in node ? node.childNodes : [];
}

function attribute(element: Element, name: string): string | undefined {
  return element.attrs.find(attr => attr.name === name)?.value;
}

function tokens(element: Element, name: string): string[] {
  return (attribute(element, name) ?? "").toLowerCase().split(/[ \t\n\f\r]+/).filter(Boolean);
}

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

function find(node: Node, matches: (element: Element) => boolean): Element | undefined {
  for (const child of children(node)) {
    if (!isElement(child)) continue;
    if (matches(child)) return child;
    const found = find(child, matches);
    if (found) return found;
  }
  return undefined;
}

/**
 * Whether an element is rendered: not one of the skipped kinds, and not [hidden] or [aria-hidden].
 *
 * [hidden]: https://html.spec.whatwg.org/multipage/interaction.html#the-hidden-attribute
 * [aria-hidden]: https://www.w3.org/TR/wai-aria-1.2/#aria-hidden
 */
function shown(element: Element): boolean {
  return !skipped.has(element.tagName) && attribute(element, "hidden") === undefined && attribute(element, "aria-hidden") !== "true";
}

/**
 * Whether an element and every element around it are shown: a page may hold several [main] elements but shows one.
 *
 * [main]: https://html.spec.whatwg.org/multipage/grouping-content.html#the-main-element
 */
function rendered(element: Element): boolean {
  const parent = element.parentNode;
  return shown(element) && (parent === null || !isElement(parent) || rendered(parent));
}

function text(node: Node): string {
  if ("value" in node && node.nodeName === "#text") return node.value;
  return isElement(node) && node.tagName === "br" ? "\n" : children(node).map(text).join("");
}

function blocks(node: Node): string[] {
  const out: string[] = [];
  let inline = "";
  const flush = () => {
    const paragraph = lines(inline).join("\\\n");
    if (paragraph) out.push(guard(paragraph));
    inline = "";
  };
  for (const child of children(node)) {
    if (!isElement(child)) {
      inline += words(child);
      continue;
    }
    if (!shown(child)) continue;
    const block = blockOf(child);
    if (block === undefined) {
      inline += inlineOf(child, false);
      continue;
    }
    flush();
    out.push(...block);
  }
  flush();
  return out;
}

function blockOf(element: Element): string[] | undefined {
  const name = element.tagName;
  const heading = /^h([1-6])$/.exec(name);
  if (heading) {
    const content = lines(inlineOf(element, false)).join(" ");
    return content ? [`${"#".repeat(Number(heading[1]))} ${content}`] : [];
  }
  if (name === "p" || containers.has(name)) return blocks(element);
  if (name === "hr") return ["***"];
  if (name === "pre") return collapse(text(element)) ? [fenced(element)] : [];
  if (name === "blockquote") {
    const quoted = blocks(element).join("\n\n");
    return quoted ? [quoted.split("\n").map(line => (line ? `> ${line}` : ">")).join("\n")] : [];
  }
  if (name === "ul" || name === "ol") {
    const items = children(element).filter((child): child is Element => isElement(child) && child.tagName === "li" && shown(child));
    const rendered = items.map((item, index) => {
      const marker = name === "ol" ? `${index + 1}. ` : "- ";
      const content = blocks(item).join("\n\n").split("\n");
      return content.map((line, at) => (at === 0 ? marker + line : line ? " ".repeat(marker.length) + line : "")).join("\n");
    });
    return rendered.length ? [rendered.join("\n")] : [];
  }
  if (name === "table") return table(element);
  return undefined;
}

function inlineOf(node: Element, cell: boolean): string {
  const content = () => children(node).map(child => (isElement(child) ? (shown(child) ? inlineOf(child, cell) : "") : words(child))).join("");
  switch (node.tagName) {
    case "br":
      return "\n";
    case "img": {
      const alt = collapse(attribute(node, "alt") ?? "");
      const src = attribute(node, "src");
      return alt && src !== undefined ? `![${escape(alt)}](${destination(src)})` : "";
    }
    case "code": {
      const code = collapse(text(node));
      return code ? span(cell ? code.replaceAll("|", "\\|") : code) : "";
    }
    case "a": {
      const href = attribute(node, "href");
      const label = lines(content()).join(" ") || escape(collapse(attribute(node, "aria-label") ?? ""));
      if (href === undefined) return label;
      return label ? `[${label}](${destination(href)})` : "";
    }
    default:
      return block(node.tagName) ? ` ${content()} ` : content();
  }
}

function table(element: Element): string[] {
  const rows: Element[] = [];
  const collect = (node: Node) => {
    for (const child of children(node)) {
      if (!isElement(child) || !shown(child)) continue;
      if (child.tagName === "tr") rows.push(child);
      else if (["thead", "tbody", "tfoot"].includes(child.tagName)) collect(child);
    }
  };
  collect(element);
  const cells = rows.map(row =>
    children(row)
      .filter((cell): cell is Element => isElement(cell) && (cell.tagName === "td" || cell.tagName === "th") && shown(cell))
      .map(cell => lines(inlineOf(cell, true)).join(" ")),
  );
  const width = Math.max(0, ...cells.map(row => row.length));
  if (!width) return [];
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, at) => row[at] ?? "").join(" | ")} |`;
  const [header = [], ...body] = cells;
  return [[line(header), line(Array(width).fill("---")), ...body.map(line)].join("\n")];
}

/**
 * A [fenced code block] in the language the HTML names by a [`language-` class].
 *
 * [fenced code block]: https://spec.commonmark.org/0.31.2/#fenced-code-blocks
 * [`language-` class]: https://html.spec.whatwg.org/multipage/text-level-semantics.html#the-code-element
 */
function fenced(pre: Element): string {
  const code = find(pre, element => element.tagName === "code");
  const language = [...tokens(pre, "class"), ...(code ? tokens(code, "class") : [])].find(name => name.startsWith("language-"))?.slice("language-".length) ?? "";
  const content = text(pre).replace(/\n$/, "");
  const fence = "`".repeat(Math.max(3, ...Array.from(content.matchAll(/`+/g), ([run]) => run.length + 1)));
  return `${fence}${language}\n${content}\n${fence}`;
}

/**
 * A [code span], fenced by more backticks than any run inside it.
 *
 * [code span]: https://spec.commonmark.org/0.31.2/#code-spans
 */
function span(code: string): string {
  const fence = "`".repeat(Math.max(1, ...Array.from(code.matchAll(/`+/g), ([run]) => run.length + 1)));
  const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

/**
 * A [link destination], between angle brackets when it holds what a bare one cannot.
 *
 * [link destination]: https://spec.commonmark.org/0.31.2/#link-destination
 */
function destination(href: string): string {
  const url = href.replace(/[\r\n]/g, "");
  return /[\x00-\x20\x7f()<>\\]/.test(url) || url === "" ? `<${url.replace(/[<>\\]/g, "\\$&")}>` : url;
}

/**
 * Text with its [ASCII whitespace] stripped and collapsed.
 *
 * [ASCII whitespace]: https://infra.spec.whatwg.org/#strip-and-collapse-ascii-whitespace
 */
function collapse(value: string): string {
  return value.replace(/[ \t\n\f\r]+/g, " ").replace(/^ | $/g, "");
}

function lines(inline: string): string[] {
  return inline.split("\n").map(collapse).filter(Boolean);
}

/**
 * Text with every character CommonMark could read as markup [escaped].
 *
 * [escaped]: https://spec.commonmark.org/0.31.2/#backslash-escapes
 */
function escape(value: string): string {
  return value.replace(/[\\`*_[\]<>#|&~!]/g, "\\$&");
}

/**
 * A paragraph that reads as text where its first characters would start a [list item] or a [thematic break].
 *
 * [list item]: https://spec.commonmark.org/0.31.2/#list-items
 * [thematic break]: https://spec.commonmark.org/0.31.2/#thematic-breaks
 */
function guard(paragraph: string): string {
  return paragraph.replace(/^([-+])/, "\\$1").replace(/^(\d+)([.)])/, "$1\\$2");
}
