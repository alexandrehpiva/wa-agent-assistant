import { describe, expect, it } from "vitest";
import { onGateDenial, publishGateDenial } from "../../../src/agent/human-gate/denial-feed.js";

describe("gate denial feed", () => {
  it("Given a denial before anyone listens, when the assistant subscribes, then it receives the buffered denial once", () => {
    publishGateDenial({ action: "admin.reload.escalation", at: 1 });
    const seen: unknown[] = [];
    const stop = onGateDenial((d) => seen.push(d));
    expect(seen).toEqual([{ action: "admin.reload.escalation", at: 1 }]);

    publishGateDenial({ action: "admin.reload.escalation", at: 2 });
    expect(seen).toHaveLength(2);
    stop();

    const again: unknown[] = [];
    const stop2 = onGateDenial((d) => again.push(d));
    expect(again).toEqual([]);
    stop2();
  });
});
