import { App } from "holon-sh/app";
import { createApps } from "holon-sh/runtime";

const { peer } = createApps({ name: "relay-app", version: "1.0.0" }, { peer: null });

export default new App({
  name: "relay-app", version: "1.0.0", description: "Relays",
  setup: server => void server.registerTool("relay", {}, async () => {
    await peer.tools.call({ name: "echo", arguments: {} });
    return { content: [] };
  }),
});
