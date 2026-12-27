import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyTransport, createPairingStore, isPrivateOrMeshHost, isValidPairingToken, maskToken, parsePairingPayload } from "../src/pairing.mjs";

const VALID_TOKEN = "0123456789abcdef0123456789abcdef";
const VALID_TOKEN_2 = "fedcba9876543210fedcba9876543210";

function makeMemAdapter() {
  const m = new Map();
  return {
    async getItem(k) { return m.has(k) ? m.get(k) : null; },
    async setItem(k, v) { m.set(k, String(v)); },
    async removeItem(k) { m.delete(k); }
  };
}

describe("QR & Manual Pairing Payload Validation", () => {
  it("parses Same Wi-Fi LAN HTTP pairing URL cleanly", () => {
    const res = parsePairingPayload(`http://192.168.1.42:51234/mobile?token=${VALID_TOKEN}`);
    assert.equal(res.ok, true);
    assert.equal(res.profile.transport, "wifi");
    assert.equal(res.profile.baseUrl, "http://192.168.1.42:51234");
    assert.equal(res.profile.host, "192.168.1.42");
    assert.equal(res.profile.port, 51234);
    assert.equal(res.profile.token, VALID_TOKEN);
    assert.equal(res.profile.maskedToken, "0123...cdef");
  });

  it("classifies Tailscale CGNAT (100.64.0.0/10) and .ts.net links", () => {
    const resIp = parsePairingPayload(`http://100.88.12.5:48812/mobile?token=${VALID_TOKEN}`);
    assert.equal(resIp.ok, true);
    assert.equal(resIp.profile.transport, "tailscale");

    const resDns = parsePairingPayload(`http://macbook.tail1234.ts.net:48812/mobile?token=${VALID_TOKEN}`);
    assert.equal(resDns.ok, true);
    assert.equal(resDns.profile.transport, "tailscale");
    assert.equal(isPrivateOrMeshHost("100.64.0.1"), true);
    assert.equal(isPrivateOrMeshHost("100.128.0.1"), false);
  });

  it("parses Remote Cloudflare HTTPS pairing URL", () => {
    const res = parsePairingPayload(`https://kitchen-demo.trycloudflare.com/mobile?token=${VALID_TOKEN}`);
    assert.equal(res.ok, true);
    assert.equal(res.profile.transport, "remote-https");
    assert.equal(res.profile.port, 443);
    assert.equal(classifyTransport(new URL("https://example.trycloudflare.com/mobile")), "remote-https");
  });

  it("parses kitchen://pair deep links and JSON QR payloads", () => {
    const deep1 = parsePairingPayload(`kitchen://pair?host=192.168.1.20&port=5050&token=${VALID_TOKEN}&label=Studio%20Mac`);
    assert.equal(deep1.ok, true);
    assert.equal(deep1.profile.baseUrl, "http://192.168.1.20:5050");
    assert.equal(deep1.profile.label, "Studio Mac");

    const deep2 = parsePairingPayload(`kitchen://pair?url=${encodeURIComponent(`https://demo.trycloudflare.com/mobile?token=${VALID_TOKEN}`)}`);
    assert.equal(deep2.ok, true);
    assert.equal(deep2.profile.transport, "remote-https");

    const jsonRes = parsePairingPayload(JSON.stringify({ url: `http://10.0.0.5:49000/mobile?token=${VALID_TOKEN}`, label: "Lab" }));
    assert.equal(jsonRes.ok, true);
    assert.equal(jsonRes.profile.label, "Lab");
  });

  it("rejects short tokens, non-hex tokens, embedded credentials, and plain HTTP on public hosts", () => {
    assert.equal(isValidPairingToken("short123"), false);
    assert.equal(isValidPairingToken("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), false);
    assert.equal(parsePairingPayload("http://192.168.1.42:5000/mobile?token=too-short").ok, false);
    assert.equal(parsePairingPayload(`https://user:pass@kitchen.trycloudflare.com/mobile?token=${VALID_TOKEN}`).ok, false);
    assert.equal(parsePairingPayload(`http://public.example.com:8080/mobile?token=${VALID_TOKEN}`).ok, false);
    assert.equal(parsePairingPayload(`javascript:alert(1)`).ok, false);
    assert.equal(maskToken(VALID_TOKEN), "0123...cdef");
  });

  it("persists, switches, lists (masked), and removes pairing profiles", async () => {
    const store = createPairingStore(makeMemAdapter());
    const wifi = parsePairingPayload(`http://192.168.1.42:51234/mobile?token=${VALID_TOKEN}`).profile;
    const remote = parsePairingPayload(`https://demo.trycloudflare.com/mobile?token=${VALID_TOKEN_2}`).profile;

    await store.saveProfile(wifi);
    await store.saveProfile(remote);
    const active1 = await store.getActiveProfile();
    assert.equal(active1.id, remote.id);

    const listed = await store.listProfiles();
    assert.equal(listed.length, 2);
    assert.equal(listed[0].token, undefined);
    assert.equal(listed[0].maskedToken, "fedc...3210");

    await store.setActiveProfile(wifi.id);
    assert.equal((await store.getActiveProfile()).id, wifi.id);

    await store.removeProfile(wifi.id);
    assert.equal((await store.listProfiles()).length, 1);
    await store.clearAll();
    assert.equal(await store.getActiveProfile(), null);
  });
});
