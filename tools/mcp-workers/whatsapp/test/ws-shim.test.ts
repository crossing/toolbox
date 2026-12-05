// The workerd WebSocket shim's close/error contract. Baileys awaits `close`
// after calling close(), so every way a socket can end has to produce exactly
// one `close` event, as node-ws does. The case that used to break: a
// <failure> stanza makes Baileys close the socket, and workerd answers with
// "Network connection lost" rather than a close event.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WorkerdWebSocket from "../src/ws-shim";

class FakeWorkerdSocket {
  listeners = new Map<string, ((event: unknown) => void)[]>();
  closed: [number | undefined, string | undefined][] = [];
  accept() {}
  send() {}
  close(code?: number, reason?: string) {
    this.closed.push([code, reason]);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

let fake: FakeWorkerdSocket;

beforeEach(() => {
  vi.useFakeTimers();
  fake = new FakeWorkerdSocket();
  vi.stubGlobal("fetch", vi.fn(async () => ({ status: 101, webSocket: fake })));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** An open shim, with every event it emits recorded in order. */
async function openShim() {
  const ws = new WorkerdWebSocket("wss://example.test/ws");
  const events: string[] = [];
  ws.on("error", (err: Error) => events.push(`error:${err.message}`));
  ws.on("close", (code: number) => events.push(`close:${code}`));
  await new Promise<void>((resolve) => ws.once("open", () => resolve()));
  return { ws, events };
}

describe("WorkerdWebSocket close/error contract", () => {
  it("emits close when workerd errors while a close() is pending", async () => {
    const { ws, events } = await openShim();
    let closeSeen = false;
    ws.close();
    // Baileys' WebSocketClient.close() registers this after calling close().
    ws.once("close", () => {
      closeSeen = true;
    });
    fake.fire("error", { message: "Network connection lost." });

    expect(closeSeen).toBe(true);
    expect(events).toEqual(["error:Network connection lost.", "close:1006"]);
    expect(ws.readyState).toBe(WorkerdWebSocket.CLOSED);

    // The 5 s fallback must not emit a second close.
    vi.advanceTimersByTime(6000);
    expect(events).toEqual(["error:Network connection lost.", "close:1006"]);
  });

  it("follows a spontaneous error with exactly one close", async () => {
    const { ws, events } = await openShim();
    fake.fire("error", { message: "Network connection lost." });
    fake.fire("close", { code: 1006, reason: "" });
    fake.fire("error", { message: "again" });

    expect(events).toEqual(["error:Network connection lost.", "close:1006"]);
    expect(ws.readyState).toBe(WorkerdWebSocket.CLOSED);
  });

  it("passes a real close event through unchanged", async () => {
    const { events } = await openShim();
    fake.fire("close", { code: 1000, reason: "bye" });
    expect(events).toEqual(["close:1000"]);
  });

  it("still synthesizes close when close() gets no answer at all", async () => {
    const { ws, events } = await openShim();
    ws.close();
    expect(events).toEqual([]);
    vi.advanceTimersByTime(5000);
    expect(events).toEqual(["close:1006"]);
  });

  it("emits error then close when the upgrade fetch fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("dns failure"))));
    const ws = new WorkerdWebSocket("wss://example.test/ws");
    const events: string[] = [];
    ws.on("error", (err: Error) => events.push(`error:${err.message}`));
    ws.on("close", (code: number) => events.push(`close:${code}`));
    await vi.waitFor(() => expect(events).toEqual(["error:dns failure", "close:1006"]));
  });

  it("emits error then close when the upgrade is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 403 })));
    const ws = new WorkerdWebSocket("wss://example.test/ws");
    const events: string[] = [];
    ws.on("unexpected-response", () => events.push("unexpected-response"));
    ws.on("error", (err: Error) => events.push(`error:${err.message}`));
    ws.on("close", (code: number) => events.push(`close:${code}`));
    await vi.waitFor(() =>
      expect(events).toEqual([
        "unexpected-response",
        "error:websocket upgrade failed (status 403)",
        "close:1006",
      ]),
    );
  });
});
