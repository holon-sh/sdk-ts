declare module "turndown" {
  interface Node {
    hasAttribute(name: string): boolean;
    getAttribute(name: string): string | null;
  }
  export default class TurndownService {
    constructor(options?: { headingStyle?: "atx"; codeBlockStyle?: "fenced" });
    remove(filter: string[]): this;
    addRule(key: string, rule: { filter: (node: Node) => boolean; replacement: () => string }): this;
    turndown(html: string): string;
  }
}
