import type { ReactNode } from "react";

/** A calm heads-up (not an error): the owner may go on. */
export function InfoNotice({ children }: { children: ReactNode }) {
  return (
    <p className="notice notice-info" role="note">
      {children}
    </p>
  );
}
