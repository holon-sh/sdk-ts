import type { HolonFn } from "./app.js";
import type { Tasks } from "./ext/tasks.server.js";
import type { Effect } from "./holder.js";

export type { TaskState } from "./ext/tasks.server.js";
export { TaskCancelled, type Task, type TaskStatus } from "./protocol.js";

type Starting<In, Out, E extends Effect, F> = HolonFn<In, Out, E, F> & { readonly "~holon.fn": { readonly task: true } };

/**
 * Says that a function declared with `app.fn` starts work and returns an id for it that nobody can guess. The app does that
 * work and keeps its state itself: `get` returns the state, or `null` when this caller has no such task, and `cancel` stops
 * the work. What callers get of the function is the `value` of the completed task, sent as any other return value.
 */
export function task<In, E extends Effect, F, T>(declared: F & HolonFn<In, string, E, F>, tasks: Tasks<T>): F & Starting<In, T, E, F>;
export function task<In, E extends Effect, F, T>(declared: HolonFn<In, string, E, F>, tasks: Tasks<T>): Starting<In, T, E, F>;
export function task(declared: HolonFn & { "~holon.task"?: (tasks: Tasks<unknown>) => void }, tasks: Tasks<unknown>): object {
  if (!declared["~holon.task"]) throw new TypeError("task takes a function that app.fn has declared; write task(app.fn.write(...), { get })");
  declared["~holon.task"](tasks);
  return declared;
}
