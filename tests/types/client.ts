import type { AppClient, CompleteResult, CreateTaskResult, HolonApps, OwnApp, SessionClient, Task, TaskProgress, Tool, ToolCall, ToolResult, Tools, Untyped } from "holon-sh/runtime";

interface Mail {
  inputs: { search: { query: string; limit?: number }; refresh: {}; archive: { id: string }; tasks: { list: string }; then: { after: string }; status: { folder: string } };
  outputs: { search: { threads: string[] }; tasks: { open: number }; status: { unread: number } };
  returns: { refresh: "void" };
  resources: { "mail://unread": { count: number } };
  subscriptions: { mailArrived: { folder: string }; heartbeat: {}; status: { folder: string } };
  occurrences: { mailArrived: { subject: string }; heartbeat: { seq: number }; status: { unread: number } };
}
interface Reports {
  inputs: { exportOrders: { store: string }; tidy: {}; orders: { store?: string }; pack: { id: string } };
  outputs: { exportOrders: { url: string }; orders: { ids: string[] }; pack: { ok: boolean } };
  returns: { tidy: "void" };
  resources: {};
  subscriptions: { orderPlaced: { store: string } };
  occurrences: { orderPlaced: { id: number; item: string } };
  tasks: { exportOrders: true; tidy: true };
  reads: { orders: true };
}
interface Notes {
  inputs: { remind: { at: string }; tasks: { since: string } };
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
export const recap: ToolCall = apps.notes.tools.prepare({ name: "tasks", arguments: { since: "monday" } });
export const open: ToolResult<{ open: number }> = await apps.mail.tools.call({ name: "tasks", arguments: { list: "inbox" } });
export const started: ToolResult<{ threads: string[] }> | CreateTaskResult = await apps.mail.tasks.start({ name: "search", arguments: { query: "invoices" } });
export const { count }: { count: number } = await apps.mail.resources["mail://unread"].read();

const since: string = await apps.mail.mailArrived.now({ folder: "inbox" }, { headers: { "x-workspace": "a" } });
for await (const { id, cursor, data } of apps.mail.mailArrived.subscribe({ folder: "inbox" }, { since, headers: { "x-workspace": "a" } })) {
  id satisfies string;
  cursor satisfies string;
  data.subject satisfies string;
}
const hbSince: string = await apps.mail.heartbeat.now();
for await (const { data } of apps.mail.heartbeat.subscribe({ since: hbSince })) data.seq satisfies number;
for await (const { data } of apps.mail.heartbeat.subscribe({}, { since: hbSince })) data.seq satisfies number;
const { unread }: { unread: number } = await apps.mail.status({ folder: "inbox" });
void unread;
const statusSince: string = await apps.mail.status.now({ folder: "inbox" });
for await (const { data } of apps.mail.status.subscribe({ folder: "inbox" }, { since: statusSince })) data.unread satisfies number;

await apps.actAs("ada", { actor: "scheduler" }).mail.search({ query: "invoices" });
await apps.files.tools.call({ name: "save", arguments: { path: "a.txt" } });
export const same: typeof apps.mail = await apps.mail;
export const hosted: SessionClient<Mail> = apps.mail;
const tools: Tools<Mail> = apps.mail;
export const found: { threads: string[] } = await tools.search({ query: "invoices" });
export const names: Record<keyof Tools<Mail>, true> = { search: true, refresh: true, archive: true, status: true };
export const exporting: Task<{ url: string }> = await apps.reports.exportOrders.start({ store: "sf" }, { elicit: () => ({ action: "accept" }) });
export const { url }: { url: string } = await apps.asApp().reports.exportOrders.task(exporting.id).result({ signal: AbortSignal.timeout(1000) });
const state: TaskProgress<{ url: string }> = await exporting.status();
export const progress: string | undefined = state.status === "completed" ? state.value.url : state.status === "cancelled" ? undefined : state.message;
export const tidied: Task<void> = await apps.reports.tidy.start();
await exporting.cancel();
for await (const { ids } of apps.reports.orders.watch({}, { signal: AbortSignal.timeout(1000) })) ids.length satisfies number;
export const awaited: { url: string } = await apps.reports.exportOrders({ store: "sf" });
export const listOrders: (input: { store?: string }) => Promise<{ ids: string[] }> = apps.reports.orders;
export const pack: Tool<{ id: string }, { ok: boolean }> = apps.reports.pack;
await apps.reports.orders();
const relayed: SessionClient<Reports> = apps.reports;
await relayed.pack({ id: "1" });

// @ts-expect-error
apps.mail.events;
// @ts-expect-error
apps.mail.mailArrived.subscribe({ folder: "inbox" }, {});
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
await apps.mail.search();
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
apps.notes.tasks.prepare({ since: "monday" });
// @ts-expect-error
apps.notes.tools.call({ name: "remind", arguments: { at: "09:00" } });
// @ts-expect-error
apps.mail.tools.prepare({ name: "tasks", arguments: {} });
// @ts-expect-error
apps.mail.tools.prepare({ name: "send", arguments: {} });
// @ts-expect-error
await apps.files.save({ path: "a.txt" });
