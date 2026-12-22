export interface Order { id: string; item: string; owner: string }
const kept = new Map<string, Order>([["ada-1", { id: "ada-1", item: "a lamp", owner: "ada" }], ["eve-1", { id: "eve-1", item: "a desk", owner: "eve" }]]);
export const orders = {
  get: (id: string) => kept.get(id),
  remove: async (id: string, _options: { signal: AbortSignal }) => kept.delete(id),
  open: () => kept.size,
};
