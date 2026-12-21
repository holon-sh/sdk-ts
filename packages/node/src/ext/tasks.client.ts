import type { Client, Result } from "@modelcontextprotocol/client";
import { patient, unchecked, type EndpointLink } from "../link.js";
import type { CallOptions, CreateTaskResult, Task } from "../protocol.js";
import type { RuntimeClient } from "../runtime.js";
import { downloads } from "./files.client.js";

export const isCreateTaskResult = (value: unknown): value is CreateTaskResult =>
  typeof value === "object" && value !== null && "resultType" in value && value.resultType === "task";

export function tasks(link: EndpointLink, startTask: RuntimeClient["startTask"]): Pick<RuntimeClient, "startTask" | "getTask" | "updateTask" | "cancelTask"> {
  const ask = <T>(client: Client, method: string, params: Record<string, unknown>, options?: CallOptions) =>
    client.request({ method, params }, unchecked<T>(), patient(options));
  const send = <T>(method: string, params: Record<string, unknown>, options?: CallOptions) =>
    link.connected(options, ({ client }) => ask<T>(client, method, params, options), { tasks: true });
  return {
    startTask,
    getTask: (taskId, options) => link.connected(options, async connection => {
      const task = await ask<Task>(connection.client, "tasks/get", { taskId }, options);
      return task.status === "completed" ? { ...task, result: await downloads(task.result, connection) } : task;
    }, { tasks: true }),
    updateTask: (taskId, inputResponses, options) => send<Result>("tasks/update", { taskId, inputResponses }, options),
    cancelTask: (taskId, options) => send<Result>("tasks/cancel", { taskId }, options),
  };
}
