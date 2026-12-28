const mcp = "https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol";

/** @type {Partial<import("typedoc").TypeDocOptions>} */
export default {
  name: "Holon TypeScript SDK",
  tsconfig: "../packages/node/tsconfig.json",
  entryPoints: ["index", "runtime", "testing", "serve", "page"].map(name => `../packages/node/src/${name}.ts`),
  readme: "index.md",
  out: "dist",
  includeVersion: true,
  hostedBaseUrl: "https://holon-sh.github.io/sdk-ts/",
  favicon: "https://holonlabs.ai/favicon.ico",
  navigation: { includeCategories: true, compactFolders: false },
  navigationLinks: {
    Docs: "https://holonlabs.ai/docs/",
    GitHub: "https://github.com/holon-sh/sdk-ts",
    npm: "https://www.npmjs.com/package/holon-sh",
  },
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
};
