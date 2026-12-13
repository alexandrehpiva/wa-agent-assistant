import { useCallback, useState } from "react";
import type { OrganizeRequest } from "./requests.js";

/** Which organization window is open, if any. */
export function useOrganizeDialog() {
  const [request, setRequest] = useState<OrganizeRequest | null>(null);
  const close = useCallback(() => setRequest(null), []);
  return { request, open: setRequest, close };
}
