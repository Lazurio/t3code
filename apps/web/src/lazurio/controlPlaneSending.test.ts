import { describe, expect, it } from "vite-plus/test";

import { beginSend, endSend, isSending } from "./controlPlaneSending";

describe("the Control Plane form's send guard", () => {
  it("lets one send run per thread, also for a form mounted again meanwhile", () => {
    expect(beginSend("env:buddy")).toBe(true);
    // A form mounted again (another tab and back) asks the same guard and is refused.
    expect(isSending("env:buddy")).toBe(true);
    expect(beginSend("env:buddy")).toBe(false);
    expect(beginSend("env:other")).toBe(true);
    endSend("env:buddy");
    expect(beginSend("env:buddy")).toBe(true);
    endSend("env:buddy");
    endSend("env:other");
  });
});
