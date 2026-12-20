import { vi } from "vitest";

/**
 * Freezes Date at second 30 of the current UTC minute; undo with vi.useRealTimers() after the test. Write limits count in
 * fixed UTC windows on the real clock, so a test that makes two counted writes could otherwise see a window end between them.
 * Only Date is faked: timers and I/O run as usual, and the Worker under SELF reads the same Date.
 */
export function pinClock(): void {
  const t = new Date();
  t.setUTCSeconds(30, 0);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(t);
}
