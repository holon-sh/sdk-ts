import type { Principal } from "holon-sh/context";

export interface Order {
  id: string;
  /** What was ordered. */
  item: string;
  /** @format date-time */
  placedAt: Date;
}

const owners = new Map([["ada-1", "ada"], ["eve-1", "eve"]]);
const placed = new Date("2026-12-01T09:00:00Z");
export const orders = {
  isOwner: (id: string, principal: Principal) => owners.get(id) === principal.subject,
  of: (principal: Principal): Order[] => [...owners].filter(([, owner]) => owner === principal.subject).map(([id]) => ({ id, item: "tea", placedAt: placed })),
  remove: async (id: string, _options: { signal: AbortSignal }) => owners.delete(id),
};
