const mcp = "https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol";

/** @type {Partial<import("typedoc").TypeDocOptions & import("typedoc-plugin-markdown").PluginOptions>} */
export default {
  name: "Holon TypeScript SDK",
  tsconfig: "../packages/node/tsconfig.json",
  entryPoints: ["index", "runtime", "testing", "serve", "page"].map(name => `../packages/node/src/${name}.ts`),
  readme: "index.md",
  out: "dist",
  includeVersion: true,
  categoryOrder: ["Declarations", "The caller", "Files", "Limits on what a function takes", "Calling other apps", "Tasks", "Watching and events", "Errors", "*"],
  sort: ["kind", "source-order"],
  excludeExternals: true,
  excludeReferences: true,
  validation: { notExported: false },
  treatWarningsAsErrors: true,
  externalSymbolLinkMappings: {
    "@modelcontextprotocol/client": { "*": `${mcp}/client/` },
    "@modelcontextprotocol/server": { "*": `${mcp}/server/` },
  },
  // The website reads the pages in this form.
  plugin: ["typedoc-plugin-markdown"],
  router: "module",
  entryFileName: "index",
  disableSources: true,
  expandObjects: true,
  hideBreadcrumbs: true,
  hideGroupHeadings: true,
  hidePageHeader: true,
  useCustomAnchors: true,
};
