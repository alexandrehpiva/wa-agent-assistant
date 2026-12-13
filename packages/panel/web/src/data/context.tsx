import { createContext, type ReactNode, useContext } from "react";
import type { ApiClient } from "../api/client.js";
import type { QueryCache } from "./query-cache.js";

export type LiveStatus = "connecting" | "live" | "reconnecting";

interface Services {
  api: ApiClient;
  cache: QueryCache;
  live: LiveStatus;
  now: number;
}

const ServicesContext = createContext<Services | null>(null);

export function ServicesProvider({ value, children }: { value: Services; children: ReactNode }) {
  return <ServicesContext.Provider value={value}>{children}</ServicesContext.Provider>;
}

function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("ServicesProvider is missing");
  return services;
}

export const useApi = (): ApiClient => useServices().api;
export const useCache = (): QueryCache => useServices().cache;
export const useLiveStatus = (): LiveStatus => useServices().live;
/** Current time, refreshed by one shared timer so relative times stay fresh without a timer per row. */
export const useNow = (): number => useServices().now;
