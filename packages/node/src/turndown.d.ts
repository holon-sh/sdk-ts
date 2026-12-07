declare module "turndown" {
  export default class TurndownService {
    constructor(options?: { headingStyle?: "atx" });
    addRule(key: string, rule: { filter: string; replacement: (content: string, node: { textContent: string }) => string }): this;
    turndown(html: object | string): string;
  }
}
