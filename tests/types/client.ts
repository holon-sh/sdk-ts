import { bindApps, type AppClient, type CompleteResult, type CreateTaskResult, type HolonApps, type OwnApp, type Returned, type SessionClient, type Task, type ToolCall, type ToolResult, type Tools, type Untyped } from "holon-sh/runtime";

interface Mail {
  inputs: { search: { query: string; limit?: number }; refresh: {}; archive: { id: string }; tasks: { list: string }; then: { after: string } };
  outputs: { search: { threads: string[] }; tasks: { open: number } };
  returns: { refresh: "void" };
  resources: { "mail://unread": { count: number } };
  subscriptions: { "mail.arrived": { folder: string } };
  occurrences: { "mail.arrived": { subject: string } };
}
interface Reports {
  inputs: { exportOrders: { store: string }; tidy: {}; orders: { store?: string }; pack: { id: string } };
  outputs: { exportOrders: { url: string }; orders: { ids: string[] }; pack: { ok: boolean } };
  returns: { tidy: "void" };
  resources: {};
  subscriptions: {};
  occurrences: {};
  tasks: { exportOrders: true; tidy: true };
  reads: { orders: true };
}
interface Notes {
  inputs: { remind: { at: string }; events: { since: string } };
  outputs: {};
  returns: {};
  resources: {};
  subscriptions: {};
  occurrences: {};
}

declare const apps: HolonApps<{ readonly mail: AppClient<Mail>; readonly files: AppClient<Untyped>; readonly notes: OwnApp<Notes>; readonly reports: AppClient<Reports> }>;
declare const draft: { query?: string };

export const { threads }: { threads: string[] } = await apps.mail.search({ query: "invoices" });
export const refreshed: void = await apps.mail.refresh();
export const archived: CompleteResult<unknown> = await apps.mail.archive({ id: "1" });
export const search: ToolCall = apps.mail.search.prepare({ query: "invoices" });
export const reminder: ToolCall = apps.asApp().notes.remind.prepare({ at: "09:00" });
export const listing: ToolCall = apps.mail.tools.prepare({ name: "tasks", arguments: { list: "inbox" } });
export const recap: ToolCall = apps.notes.tools.prepare({ name: "events", arguments: { since: "monday" } });
export const open: ToolResult<{ open: number }> = await apps.mail.tools.call({ name: "tasks", arguments: { list: "inbox" } });
export const started: ToolResult<{ threads: string[] }> | CreateTaskResult = await apps.mail.tasks.start({ name: "search", arguments: { query: "invoices" } });
export const { count }: { count: number } = await apps.mail.resources["mail://unread"].read();
for await (const { data } of await apps.mail.events.subscribe("mail.arrived", { folder: "inbox" })) data.subject satisfies string;
await apps.actAs("ada", { actor: "scheduler" }).mail.search({ query: "invoices" });
await apps.files.tools.call({ name: "save", arguments: { path: "a.txt" } });
export const same: typeof apps.mail = await apps.mail;
export const hosted: SessionClient<Mail> = apps.mail;
const tools: Tools<Mail> = apps.mail;
export const found: { threads: string[] } = await tools.search({ query: "invoices" });
export const names: Record<keyof Tools<Mail>, true> = { search: true, refresh: true, archive: true };
export const exporting: Task<{ url: string }> = await apps.reports.exportOrders.start({ store: "sf" }, { elicit: () => ({ action: "accept" }) });
export const { url }: { url: string } = await apps.asApp().reports.exportOrders.task(exporting.id).result({ signal: AbortSignal.timeout(1000) });
const state = await exporting.status();
export const progress: string | undefined = state.done ? state.value.url : state.message;
export const tidied: Task<void> = await apps.reports.tidy.start();
await exporting.cancel();
for await (const { ids } of apps.reports.orders.watch({}, { signal: AbortSignal.timeout(1000) })) ids.length satisfies number;
export const awaited: { url: string } = await apps.reports.exportOrders({ store: "sf" });
const relayed: SessionClient<Reports> = apps.reports;
await relayed.pack({ id: "1" });

const inlineContract = {
  tools: [
    { name: "summary", inputSchema: { type: "object" } },
    { name: "clear", inputSchema: { type: "object" } },
    { name: "items", inputSchema: { type: "object" } },
  ],
  returns: { summary: "text", clear: "void", items: "value" },
} as const;
const { inline } = bindApps({ name: "app", version: "1" }, { inline: inlineContract }, { inline: { endpoint: "https://example.com/mcp" } });
export const inlineSummary: string = await inline.summary({});
export const inlineCleared: void = await inline.clear({});
export const inlineItemsNotNever: [Awaited<ReturnType<typeof inline.items>>] extends [never] ? never : true = true;
export type CheckedReturned = Returned<{ list: { result: string[] }; raw: unknown }, { list: "value"; raw: "value"; note: "text"; empty: "void" }>;
export const returnedChecks: [CheckedReturned["list"], [CheckedReturned["raw"]] extends [never] ? never : true, CheckedReturned["note"], CheckedReturned["empty"]] = [["a"], true, "ok", undefined];

// @ts-expect-error
const badInlineSummary: number = await inline.summary({});
// @ts-expect-error
state.value;
// @ts-expect-error
await apps.reports.pack.start({ id: "1" });
// @ts-expect-error
apps.reports.pack.task("1");
// @ts-expect-error
apps.reports.pack.watch({ id: "1" });
// @ts-expect-error
apps.reports.exportOrders.watch({ store: "sf" });
// @ts-expect-error
await apps.reports.orders.start({});
// @ts-expect-error
await apps.reports.exportOrders.start({ shop: "sf" });
// @ts-expect-error
await relayed.exportOrders.start({ store: "sf" });
// @ts-expect-error
relayed.orders.watch({});
// @ts-expect-error
apps.mail.search.watch({ query: "invoices" });
// @ts-expect-error
await apps.mail.search({ query: 1 });
// @ts-expect-error
await apps.mail.serach({ query: "invoices" });
// @ts-expect-error
await apps.mail.tasks({ list: "inbox" });
// @ts-expect-error
await apps.mail.tools.call({ name: "send", arguments: {} });
// @ts-expect-error
open.resultType === "task";
// @ts-expect-error
apps.asApp().asApp();
// @ts-expect-error
apps.mail.search.prepare(draft);
// @ts-expect-error
apps.notes.remind({ at: "09:00" });
// @ts-expect-error
apps.notes.events.prepare({ since: "monday" });
// @ts-expect-error
apps.notes.tools.call({ name: "remind", arguments: { at: "09:00" } });
// @ts-expect-error
apps.mail.tools.prepare({ name: "tasks", arguments: {} });
// @ts-expect-error
apps.mail.tools.prepare({ name: "send", arguments: {} });
// @ts-expect-error
await apps.files.save({ path: "a.txt" });
