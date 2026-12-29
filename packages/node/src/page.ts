/**
 * Shows an app's page in the hosts that have [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview). An
 * `App` does this by itself when it gets a `page`. Use {@link createPage} to pass options such as a `csp`, or with an
 * `McpServer` of the MCP SDK's own. The page itself is written with
 * [`holon-ui`](https://holonlabs.ai/docs/reference/holon-ui).
 *
 * @module holon-sh/page
 */
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { text as readText } from "node:stream/consumers";
import { EXTENSION_ID, type McpUiAppResourceConfig, RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError } from "@modelcontextprotocol/server";
import type { ReadResourceResult, ServerExtension, ServerExtensionContext } from "@modelcontextprotocol/server";

// An app has one page, so its ui:// URI names no app and survives renaming one.
const uri = "ui://page";
const viewPrefix = `${uri}?`;

type ViewMeta = NonNullable<NonNullable<McpUiAppResourceConfig["_meta"]>["ui"]>;

/** An app's page, as the view an MCP Apps host shows with a tool's result. Pass to `new McpServer(info, { extensions: [page] })`. */
export interface Page extends ServerExtension {
  readonly id: typeof EXTENSION_ID;
  /** A tool's `_meta`, so that hosts show the page with what the tool returns. */
  meta: { ui: { resourceUri: string } };
  /** Offers the page to a server's clients as its view. */
  setup(ctx: ServerExtensionContext): void;
}

/**
 * Makes an app's page a view extension: `file` is the page built as one HTML file or its output directory, and `ui` the view's `_meta.ui`, such as its
 * `csp`.
 *
 * ```ts
 * const page = createPage(new URL("../dist/mcp/index.html", import.meta.url));
 * const server = new McpServer({ name: "foo", version: "0.1.0" }, { extensions: [page] });
 * server.registerTool("open", { description: "Opens it", _meta: page.meta }, open);
 * ```
 */
export function createPage(file: URL, ui: ViewMeta = {}): Page {
  return {
    id: EXTENSION_ID,
    meta: { ui: { resourceUri: uri } },
    setup(ctx) {
      registerAppResource(ctx.mcp, "Page", uri, {}, async () => ({
        contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await readPage(file), _meta: { ui } }],
      }));
      ctx.use("resources/read", async (request, serverCtx, next) => {
        const requestedUri = request.params?.uri;
        const socketPath = devPageSocket();
        if (typeof requestedUri !== "string" || !requestedUri.startsWith(viewPrefix) || !socketPath) return next(request, serverCtx);
        try {
          return await next(request, serverCtx);
        } catch (error) {
          if (!(error instanceof ResourceNotFoundError)) throw error;
          return readDevPageView(requestedUri, socketPath, serverCtx.mcpReq.signal);
        }
      });
    },
  };
}

function devPageSocket(): string | undefined {
  const { HOLON_PAGE_DEV_URL, HOLON_PAGE_SOCKET } = process.env;
  return HOLON_PAGE_DEV_URL && HOLON_PAGE_SOCKET ? HOLON_PAGE_SOCKET : undefined;
}

function devPageViewPath(requestedUri: string): string {
  const encoded = new URLSearchParams(requestedUri.slice(viewPrefix.length)).toString();
  return encoded ? `/view?${encoded}` : "/view";
}

async function readDevPageView(requestedUri: string, socketPath: string, signal: AbortSignal): Promise<ReadResourceResult> {
  const path = devPageViewPath(requestedUri);
  const text = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({ socketPath, path, method: "GET", headers: { host: "page" }, agent: false, signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        res.destroy();
        reject(new ProtocolError(ProtocolErrorCode.InternalError, `The development page server returned HTTP ${status}.`));
        return;
      }
      readText(res).then(resolve, reject);
    });
    req.on("error", reject);
    req.end();
  }).catch((error: unknown) => {
    if (error instanceof ProtocolError || signal.aborted) throw error;
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The development page server is unavailable.");
  });
  return { contents: [{ uri: requestedUri, mimeType: "application/json", text }] };
}

async function readPage(file: URL): Promise<string> {
  const directory = new URL(file);
  directory.pathname = file.pathname.replace(/\/?$/, "/");
  const candidates = [new URL("mcp/index.html", directory), new URL("index.html", directory), ...(file.pathname.endsWith("/") ? [] : [file])];
  for (const candidate of candidates) {
    try {
      return await readFile(candidate, "utf8");
    } catch {}
  }
  throw new Error("The app's page has not been built.");
}
