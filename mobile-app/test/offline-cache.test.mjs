import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createOfflineCache, createOfflineOutbox } from "../src/offline-cache.mjs";

function makeSyncStorage() {
  const m = new Map();
  return {
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); }
  };
}

describe("Offline Read Cache & Outbox", () => {
  it("persists tickets, comments, agent statuses, and test logs while stripping unexpected fields", () => {
    let clock = 1700000000000;
    const mirrorWrites = [];
    const storage = makeSyncStorage();
    const cache = createOfflineCache({
      storage,
      indexedDbMirror: { put(k, v) { mirrorWrites.push({ k, v }); } },
      ttlMs: 60000,
      now: () => clock
    });

    cache.saveSnapshot("wifi:192.168.1.42", {
      projectId: "proj-1",
      projectName: "Bistro Kitchen",
      model: "flash",
      antigravityConnected: true,
      pairingToken: "SHOULD_NEVER_BE_STORED",
      agents: { orchestrator: "IDLE", builder: "WORKING: TKT-001" },
      tickets: [{
        id: "TKT-001",
        title: "Add export button",
        description: "Support CSV downloads",
        status: "HUMAN_REVIEW",
        comments: [{ author: "Reviewer", text: "Looks sharp", ts: clock }],
        testResults: [{ id: "smoke", label: "Smoke test", ok: true, output: "2/2 passed" }]
      }],
      testLogs: ["PASS smoke.test.mjs (14ms)"]
    });

    const loaded = cache.loadSnapshot("wifi:192.168.1.42");
    assert.equal(loaded.hit, true);
    assert.equal(loaded.expired, false);
    assert.equal(loaded.data.tickets.length, 1);
    assert.equal(loaded.data.tickets[0].comments[0].text, "Looks sharp");
    assert.equal(loaded.data.tickets[0].testResults[0].ok, true);
    assert.equal(loaded.data.agents.builder, "WORKING: TKT-001");
    assert.equal(loaded.data.testLogs[0], "PASS smoke.test.mjs (14ms)");
    assert.equal(JSON.stringify(loaded.data).includes("SHOULD_NEVER_BE_STORED"), false);
    assert.equal(mirrorWrites.length, 1);

    const offlineBanner = cache.getOfflineBannerState(loaded, false);
    assert.equal(offlineBanner.visible, true);
    assert.equal(offlineBanner.mode, "cached-readonly");
    assert.equal(offlineBanner.mutationsDisabled, true);
    assert.ok(offlineBanner.message.includes("1 cached ticket(s)"));

    const onlineBanner = cache.getOfflineBannerState(loaded, true);
    assert.equal(onlineBanner.visible, false);
  });

  it("expires snapshots cleanly past TTL", () => {
    let clock = 1700000000000;
    const cache = createOfflineCache({ storage: makeSyncStorage(), ttlMs: 5000, now: () => clock });
    cache.saveSnapshot("p1", { projectId: "p1", tickets: [{ id: "TKT-002", title: "Temp" }] });
    assert.equal(cache.loadSnapshot("p1").hit, true);

    clock += 6000;
    const expired = cache.loadSnapshot("p1");
    assert.equal(expired.hit, false);
    assert.equal(expired.expired, true);
    assert.equal(expired.data, null);

    const banner = cache.getOfflineBannerState(expired, false);
    assert.equal(banner.mode, "offline-empty");
    assert.ok(banner.message.includes("expired"));
  });

  it("blocks destructive live mutations offline and queues/flushes comments on reconnect", async () => {
    const outbox = createOfflineOutbox({ storage: makeSyncStorage(), now: () => 1700000000000 });
    assert.equal(outbox.canExecuteMutation("approve", false).allowed, false);
    assert.equal(outbox.canExecuteMutation("execute", false).allowed, false);
    assert.equal(outbox.canExecuteMutation("stop", false).allowed, false);
    assert.equal(outbox.canExecuteMutation("approve", true).allowed, true);
    assert.equal(outbox.canExecuteMutation("comment", false).queued, true);

    const q1 = outbox.enqueueComment({ projectId: "p1", ticketId: "TKT-001", text: "Check mobile spacing" });
    assert.equal(q1.ok, true);
    assert.equal(outbox.listPending().length, 1);

    const sent = [];
    const flushRes = await outbox.flushPending(async (item) => {
      sent.push(item);
      return { ok: true };
    });
    assert.equal(flushRes.ok, true);
    assert.equal(flushRes.flushed, 1);
    assert.equal(flushRes.remaining, 0);
    assert.equal(sent[0].ticketId, "TKT-001");
    assert.equal(outbox.listPending().length, 0);
  });
});
