import { describe, expect, it } from "vitest";

// Simulates DO single-threaded execution by serializing calls.
class FakeStorage {
  map = new Map<string, any>();
  async get(key: string) { return this.map.get(key); }
  async put(key: string, value: any) { this.map.set(key, value); }
  async delete(key: string) { this.map.delete(key); }
}
class FakeState {
  storage = new FakeStorage();
  blocked = false;
  queue: Array<() => void> = [];
  async run<T>(fn: () => Promise<T>): Promise<T> {
    // serialize like DO
    while (this.blocked) await new Promise<void>(r => this.queue.push(r));
    this.blocked = true;
    try { return await fn(); } finally { this.blocked = false; const n=this.queue.shift(); if(n) n(); }
  }
}

function currentMonth() { return new Date().toISOString().slice(0,7); }

class TestUserState {
  ctx: FakeState;
  constructor() { this.ctx = new FakeState(); }
  async checkAndConsumeToolCall(limit: number) {
    return this.ctx.run(async () => {
      const month = currentMonth();
      const stored = await this.ctx.storage.get("usage");
      const current = (!stored || stored.month !== month) ? { month, toolCalls: 0, reportRuns: 0, updatedAt: Date.now() } : stored;
      if (current.toolCalls >= limit) return { allowed:false, month, used: current.toolCalls, limit, remaining:0 };
      current.toolCalls += 1; current.updatedAt = Date.now(); await this.ctx.storage.put("usage", current);
      return { allowed:true, month, used: current.toolCalls, limit, remaining: Math.max(0, limit-current.toolCalls) };
    });
  }
}

describe("per-company usage limit concurrency", () => {
  it("does not exceed limit under 20 concurrent calls", async () => {
    const obj = new TestUserState();
    const limit = 10;
    const results = await Promise.all(Array.from({length:20}, () => obj.checkAndConsumeToolCall(limit)));
    const allowed = results.filter((r:any)=>r.allowed).length;
    const denied = results.filter((r:any)=>!r.allowed).length;
    expect(allowed).toBe(10);
    expect(denied).toBe(10);
    expect(results.filter((r:any)=>r.allowed).map((r:any)=>r.used).sort((a:number,b:number)=>a-b)).toEqual([1,2,3,4,5,6,7,8,9,10]);
  });
});
