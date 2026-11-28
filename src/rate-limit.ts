import { Fault } from "./domain.js";

export class WindowLimiter {
  private readonly windows = new Map<
    string,
    { start: number; count: number }
  >();
  private nextSweep = 0;
  constructor(
    readonly requests: number,
    readonly periodMs = 60000,
    readonly maximumKeys = 10000,
  ) {}
  consume(key: string, now = Date.now()): void {
    if (now >= this.nextSweep || this.windows.size >= this.maximumKeys) {
      for (const [name, value] of this.windows)
        if (now - value.start >= this.periodMs) this.windows.delete(name);
      this.nextSweep = now + this.periodMs;
    }
    let window = this.windows.get(key);
    if (!window) {
      if (this.windows.size >= this.maximumKeys)
        throw new Fault(
          "rate_limited",
          "Too many requests. Retry shortly.",
          429,
        );
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    if (++window.count > this.requests)
      throw new Fault("rate_limited", "Too many requests. Retry shortly.", 429);
  }
}
