/** An outbound TCP destination a bound app may reach. */
export interface EgressDestination { host: string; ports: number[] }
/** Environment variables and outbound network access returned by a binding provider's bind tool. */
export interface Binding { env?: Record<string, string>; egress?: EgressDestination[] }
