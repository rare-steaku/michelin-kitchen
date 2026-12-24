import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { createEventPayload, DEFAULT_TESTS, LLM_PROVIDERS } from "../shared/protocol.mjs";
import { getGitStatus, pushToRemote } from "./git-adapter.mjs";
import { runAgentPrompt } from "./llm-adapter.mjs";
import { loadStore, saveStore } from "./store.mjs";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 4173);
const ROOT = process.cwd();
const clients = new Set();

function broadcast(eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    res.write(frame);
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shipTicket(store, ticket, gitStatusLabel) {
  ticket.status = "SHIPPED";
  const nextTable = store.shipped.length + 1;
  const feature = {
    id: ticket.id,
    table: nextTable,
    title: ticket.title,
    summary: ticket.outputs?.builder || ticket.description || "Verified and shipped.",
    model: store.config.llm.model || "simulation-v1",
    testsPassed: ticket.testsPassed || ticket.tests || [],
    gitStatus: gitStatusLabel || "READY TO PUSH",
    shippedAt: Date.now(),
    commentsCount: (ticket.comments || []).length
  };
  const existingIdx = store.shipped.findIndex((f) => f.id === ticket.id);
  if (existingIdx >= 0) store.shipped[existingIdx] = feature;
  else store.shipped.push(feature);
  saveStore(store);
  broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
  return feature;
}

async function runConfiguredTests(config, ticket) {
  const allowed = new Set(ticket.tests || []);
  const testsToRun = (config.tests || DEFAULT_TESTS).filter((t) => t.enabled && (allowed.size === 0 || allowed.has(t.id)));
  const results = [];
  for (const test of testsToRun) {
    const parts = test.command.split(/\s+/).filter(Boolean);
    if (parts[0] !== "npm" && parts[0] !== "node") {
      results.push({ id: test.id, label: test.label, ok: false, output: "Only npm/node commands allowed in runner" });
      continue;
    }
    try {
      const { stdout } = await execFileAsync(parts[0], parts.slice(1), { cwd: ROOT });
      results.push({ id: test.id, label: test.label, ok: true, output: stdout.trim().slice(-240) });
    } catch (err) {
      results.push({ id: test.id, label: test.label, ok: false, output: String(err.stderr || err.message).slice(-240) });
    }
  }
  return results;
}

async function executeTicketPipeline(ticketId) {
  const store = loadStore();
  const ticket = store.tickets.find((t) => t.id === ticketId);
  if (!ticket) return;

  const model = store.config.llm.model || "simulation-v1";
  ticket.status = "PLANNING";
  ticket.outputs = ticket.outputs || {};
  saveStore(store);
  broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });

  const emitAgent = (agentId, state, message, layer) => {
    const payload = createEventPayload(agentId, state, message, { layer, model, ticketId: ticket.id });
    broadcast("agent", payload);
  };

  try {
    emitAgent("orchestrator", "THINKING", `Planning ${ticket.id}: ${ticket.title}`, "PROSE");
    const plan = await runAgentPrompt({ llmConfig: store.config.llm, agentId: "orchestrator", ticket, priorOutputs: ticket.outputs, projectIdea: store.config.projectIdea });
    ticket.outputs.orchestrator = plan.output;
    await delay(350);

    emitAgent("orchestrator", "WALKING", `Assigning ${ticket.id} to Researcher`, "CODEBASE");
    ticket.status = "RESEARCHING";
    saveStore(store);
    broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
    const resOut = await runAgentPrompt({ llmConfig: store.config.llm, agentId: "researcher", ticket, priorOutputs: ticket.outputs, projectIdea: store.config.projectIdea });
    ticket.outputs.researcher = resOut.output;
    emitAgent("researcher", "WORKING", resOut.output, "CODEBASE");
    await delay(450);

    ticket.status = "BUILDING";
    saveStore(store);
    broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
    const bldOut = await runAgentPrompt({ llmConfig: store.config.llm, agentId: "builder", ticket, priorOutputs: ticket.outputs, projectIdea: store.config.projectIdea });
    ticket.outputs.builder = bldOut.output;
    emitAgent("builder", "WORKING", bldOut.output, "STATIC_ANALYSIS");
    await delay(500);

    ticket.status = "VERIFYING";
    saveStore(store);
    broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
    emitAgent("reviewer", "WORKING", `Running checks for ${ticket.id}...`, "VERIFICATION");
    const testResults = await runConfiguredTests(store.config, ticket);
    ticket.testResults = testResults;
    ticket.testsPassed = testResults.filter((r) => r.ok).map((r) => r.id);
    const revOut = await runAgentPrompt({ llmConfig: store.config.llm, agentId: "reviewer", ticket, priorOutputs: { ...ticket.outputs, testResults }, projectIdea: store.config.projectIdea });
    ticket.outputs.reviewer = revOut.output;

    const failed = testResults.some((r) => !r.ok);
    if (failed) {
      ticket.status = "CHANGES_REQUESTED";
      saveStore(store);
      emitAgent("reviewer", "ERROR", `Verification failed for ${ticket.id}`, "VERIFICATION");
      broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
      return;
    }

    const mustStop = store.config.humanReviewPolicy === "always"
      || (store.config.humanReviewPolicy === "flagged" && ticket.requireHumanReview);

    if (mustStop) {
      ticket.status = "HUMAN_REVIEW";
      saveStore(store);
      emitAgent("reviewer", "THINKING", `${ticket.id} paused — awaiting human review`, "HUMAN_REVIEW");
      broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
      return;
    }

    emitAgent("reviewer", "DONE", `Verified ${ticket.id} — shipping to seating area`, "VERIFICATION");
    await delay(350);
    shipTicket(store, ticket, "LOCAL (READY TO PUSH)");
    emitAgent("orchestrator", "DONE", `${ticket.id} shipped to seating area`, "HUMAN_REVIEW");
  } catch (err) {
    ticket.status = "CHANGES_REQUESTED";
    ticket.comments.push({ author: "System", text: `Execution error: ${err.message}`, ts: Date.now() });
    saveStore(store);
    emitAgent("reviewer", "ERROR", err.message, "VERIFICATION");
    broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const body = fs.readFileSync(path.join(ROOT, "index.html"));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
    return;
  }

  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive"
    });
    res.write(": connected\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    const store = loadStore();
    const git = await getGitStatus();
    sendJson(res, 200, { ...store, providers: LLM_PROVIDERS, git });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      store.config = { ...store.config, ...body };
      saveStore(store);
      broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
      sendJson(res, 200, { ok: true, config: store.config });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tickets") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const id = `TKT-${String(store.nextTicketSeq).padStart(3, "0")}`;
      store.nextTicketSeq += 1;
      const ticket = {
        id,
        title: String(body.title || "Untitled Task").trim(),
        description: String(body.description || "").trim(),
        priority: String(body.priority || "NORMAL").toUpperCase(),
        requireHumanReview: Boolean(body.requireHumanReview),
        status: "QUEUED",
        tests: Array.isArray(body.tests) ? body.tests : ["boundaries", "statechart", "runtime"],
        comments: body.comment ? [{ author: "User", text: String(body.comment).trim(), ts: Date.now() }] : [],
        outputs: {}
      };
      store.tickets.unshift(ticket);
      saveStore(store);
      broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
      sendJson(res, 201, { ok: true, ticket });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const commentMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/comments$/);
  if (req.method === "POST" && commentMatch) {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const ticket = store.tickets.find((t) => t.id === commentMatch[1]);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      ticket.comments.push({ author: String(body.author || "User"), text: String(body.text || "").trim(), ts: Date.now() });
      saveStore(store);
      broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
      sendJson(res, 200, { ok: true, ticket });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const executeMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/execute$/);
  if (req.method === "POST" && executeMatch) {
    const store = loadStore();
    const ticket = store.tickets.find((t) => t.id === executeMatch[1]);
    if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
    executeTicketPipeline(ticket.id);
    sendJson(res, 202, { ok: true, ticketId: ticket.id });
    return;
  }

  const reviewMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/review$/);
  if (req.method === "POST" && reviewMatch) {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const ticket = store.tickets.find((t) => t.id === reviewMatch[1]);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      if (body.comment) {
        ticket.comments.push({ author: "Human Reviewer", text: String(body.comment).trim(), ts: Date.now() });
      }
      if (body.decision === "approve") {
        const feature = shipTicket(store, ticket, "APPROVED (READY TO PUSH)");
        broadcast("agent", createEventPayload("orchestrator", "DONE", `Human approved ${ticket.id} — shipped!`, { layer: "HUMAN_REVIEW", model: store.config.llm.model, ticketId: ticket.id }));
        sendJson(res, 200, { ok: true, ticket, feature });
      } else {
        ticket.status = "CHANGES_REQUESTED";
        saveStore(store);
        broadcast("agent", createEventPayload("builder", "WORKING", `Changes requested on ${ticket.id}: ${body.comment || "Review feedback"}`, { layer: "STATIC_ANALYSIS", model: store.config.llm.model, ticketId: ticket.id }));
        broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
        sendJson(res, 200, { ok: true, ticket });
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/git/status") {
    sendJson(res, 200, await getGitStatus());
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/push") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const result = await pushToRemote({
        remote: body.remote || store.config.git.remote,
        branch: body.branch || store.config.git.branch,
        remoteUrl: body.remoteUrl || store.config.git.remoteUrl,
        message: body.message || `${store.config.git.commitPrefix || "feat:"} update workspace`
      });
      if (result.ok && result.pushed) {
        store.shipped.forEach((f) => { f.gitStatus = `PUSHED (${result.remote}/${result.branch})`; });
        saveStore(store);
        broadcast("state", { config: store.config, tickets: store.tickets, shipped: store.shipped });
      }
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/emit") {
    try {
      const body = await readJsonBody(req);
      const payload = createEventPayload(body.agentId, body.state, body.message, body);
      broadcast("agent", payload);
      sendJson(res, 200, { ok: true, clients: clients.size, payload });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Poteto Kitchen Dashboard listening at http://127.0.0.1:${PORT}/`);
});
