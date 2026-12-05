// The Session's wiring from Baileys events to the bridge's handlers, driven
// through a socket stand-in. The handlers' own behaviour is covered elsewhere;
// this checks that the events reach them at all, and in the shape they expect
// — a group receipt in particular arrives on a different event with a
// timestamp instead of a status, and the store has to be given a status.

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sockets: FakeSocket[] = [];

class FakeSocket {
  ev = Object.assign(new EventEmitter(), { flush: () => {} });
  ws = new EventEmitter();
  ended = false;
  historyRequests: unknown[][] = [];
  historyRequestId: string | undefined = "PDO-1";
  async fetchMessageHistory(...args: unknown[]) {
    this.historyRequests.push(args);
    return this.historyRequestId;
  }
  end() {
    this.ended = true;
  }
}

vi.mock("baileys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("baileys")>();
  return {
    ...actual,
    default: () => {
      const sock = new FakeSocket();
      sockets.push(sock);
      return sock;
    },
  };
});

const { proto } = await import("baileys");
const { Session } = await import("../src/session");

function open(handlers: Partial<import("../src/session").SessionHandlers> = {}) {
  const log = vi.fn();
  const session = new Session({
    auth: { state: { creds: {}, keys: {} } } as never,
    onCreds: () => {},
    onMessages: () => {},
    onChats: () => {},
    log,
    ...handlers,
  });
  return { session, sock: sockets[sockets.length - 1]!, log };
}

describe("Session event wiring", () => {
  beforeEach(() => sockets.splice(0));

  it("hands messages.update to the bridge as it came", () => {
    const onMessageUpdates = vi.fn();
    const { sock } = open({ onMessageUpdates });
    const updates = [{ key: { remoteJid: "447700900111@s.whatsapp.net", fromMe: true, id: "M1" }, update: { status: 4 } }];
    sock.ev.emit("messages.update", updates);
    expect(onMessageUpdates).toHaveBeenCalledWith(updates);
  });

  it("turns a group member's receipt into the status it amounts to", () => {
    const onMessageUpdates = vi.fn();
    const { sock } = open({ onMessageUpdates });
    const key = { remoteJid: "120363000000000001@g.us", fromMe: true, id: "G1" };
    sock.ev.emit("message-receipt.update", [
      { key, receipt: { userJid: "447700900111@s.whatsapp.net", readTimestamp: 1758283200 } },
      { key, receipt: { userJid: "447700900222@s.whatsapp.net", receiptTimestamp: 1758283100 } },
    ]);
    expect(onMessageUpdates).toHaveBeenCalledWith([
      { key, update: { status: proto.WebMessageInfo.Status.READ } },
      { key, update: { status: proto.WebMessageInfo.Status.DELIVERY_ACK } },
    ]);
  });

  it("a handler that throws is logged, not fatal to the socket", () => {
    const { sock, log } = open({
      onMessageUpdates: () => {
        throw new Error("no such column");
      },
    });
    sock.ev.emit("messages.update", [{ key: { id: "M1" }, update: { status: 4 } }]);
    expect(log).toHaveBeenCalledWith("error", expect.stringContaining("no such column"));
  });

  it("does nothing for an empty batch, or when the bridge did not ask", () => {
    const onMessageUpdates = vi.fn();
    const first = open({ onMessageUpdates });
    first.sock.ev.emit("messages.update", []);
    expect(onMessageUpdates).not.toHaveBeenCalled();
    const second = open();
    expect(() => second.sock.ev.emit("message-receipt.update", [{ key: { id: "X" }, receipt: {} }])).not.toThrow();
  });
});

describe("Session.fetchHistory", () => {
  beforeEach(() => sockets.splice(0));

  const ON_DEMAND = proto.HistorySync.HistorySyncType.ON_DEMAND;
  const anchor = { key: { remoteJid: "120363000000000001@g.us", id: "A1", fromMe: false }, timestampMs: 1796470000000 };
  const msg = (id: string) => ({ key: { remoteJid: "120363000000000001@g.us", id }, messageTimestamp: 1796400000 });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("sends the request and resolves with the phone's ON_DEMAND answer, stored first", async () => {
    const onMessages = vi.fn();
    const { session, sock } = open({ onMessages });
    const pending = session.fetchHistory(anchor, 20, 5000);
    await settle();
    expect(sock.historyRequests).toEqual([[20, anchor.key, anchor.timestampMs]]);
    // Not the answer: another sync type, then another request's answer.
    sock.ev.emit("messaging-history.set", { messages: [msg("X")], chats: [], syncType: proto.HistorySync.HistorySyncType.RECENT });
    sock.ev.emit("messaging-history.set", { messages: [msg("Y")], chats: [], syncType: ON_DEMAND, peerDataRequestSessionId: "PDO-other" });
    sock.ev.emit("messaging-history.set", { messages: [msg("M1"), msg("M2")], chats: [], syncType: ON_DEMAND, peerDataRequestSessionId: "PDO-1" });
    const reply = await pending;
    expect(reply.requestId).toBe("PDO-1");
    expect(reply.messages.map((m) => m.key.id)).toEqual(["M1", "M2"]);
    // The constructor's listener stored every set as history, the answer included.
    expect(onMessages).toHaveBeenLastCalledWith([msg("M1"), msg("M2")], "history");
  });

  it("takes an ON_DEMAND set without a session id as the answer (merged by the event buffer)", async () => {
    const { session, sock } = open();
    const pending = session.fetchHistory(anchor, 50, 5000);
    await settle();
    sock.ev.emit("messaging-history.set", { messages: [], chats: [], syncType: ON_DEMAND });
    await expect(pending).resolves.toMatchObject({ messages: [] });
  });

  it("rejects when the socket closes before the phone answers", async () => {
    const { session, sock } = open();
    const pending = session.fetchHistory(anchor, 50, 5000);
    await settle();
    sock.ev.emit("connection.update", { connection: "close" });
    await expect(pending).rejects.toThrow(/connection closed/);
  });

  it("says the phone may be offline when no answer comes", async () => {
    vi.useFakeTimers();
    try {
      const { session } = open();
      const pending = session.fetchHistory(anchor, 50, 30_000);
      const assertion = expect(pending).rejects.toThrow(/did not answer the history request within 30s — is it online/);
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});
