import { fn, type Context } from "holon-sh/app";

/** Report service health and calling app. */
export const ping = fn.read(({ caller }: Context): { ok: boolean; from: string | null } => ({
  ok: true,
  from: caller?.app ?? null,
}));
