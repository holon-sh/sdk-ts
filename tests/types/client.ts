import type { AppClient, CompleteResult, CreateTaskResult, HolonApps, OwnApp, SessionClient, ToolCall, ToolResult, Tools, Untyped } from "holon-sh/runtime";

interface Mail {
  inputs: { search: { query: string; limit?: number }; refresh: {}; archive: { id: string }; tasks: { list: string }; then: { after: string } };
  outputs: { search: { threads: string[] }; tasks: { open: number } };
  returns: { refresh: "void" };
  resources: { "mail://unread": { count: number } };
  subscriptions: { "mail.arrived": { folder: string } };
  occurrences: { "mail.arrived": { subject: string } };
}
interface Notes {
  inputs: { remind: { at: string }; events: { since: string } };
  outputs: {};
  returns: {};
  resources: {};
  subscriptions: {};
  occurrences: {};
}

declare const apps: HolonApps<{ readonly mail: AppClient<Mail>; readonly files: AppClient<Untyped>; readonly notes: OwnApp<Notes> }>;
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

// @ts-expect-error
await apps.mail.search({ query: 1 });
// @ts-expect-error
await apps.mail.serach({ query: "invoices" });
// @ts-expect-error
await apps.mail.tasks({ list: "inbox" });
// @ts-expect-error
await apps.mail.then({ after: "noon" });
// @ts-expect-error
await apps.mail.tools.call({ name: "send", arguments: {} });
// @ts-expect-error
open.resultType === "task";
// @ts-expect-error
apps.mail.ext;
// @ts-expect-error
apps.asApp().asApp();
// @ts-expect-error
apps.mail.asApp();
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
apps.mail.close();
// @ts-expect-error
await apps.files.save({ path: "a.txt" });
