import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { createEventPayload, DEFAULT_TESTS, LLM_PROVIDERS } from "../shared/protocol.mjs";
import { getGitStatus, pushToRemote } from "./git-adapter.mjs";
import { runAgentPrompt } from "./llm-adapter.mjs";
import { createProjectRecord, getActiveProject, loadStore, saveStore } from "./store.mjs";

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

function summarizeProjects(store) {
  return store.projects.map((p) => ({
    id: p.id,
    name: p.config.projectName,
    kitchenName: p.config.kitchenName,
    repoPath: p.repoPath,
    theme: p.config.theme,
    model: p.config.llm.model,
    provider: p.config.llm.provider,
    lastPhase: p.lastPhase || "STANDBY",
    queuedCount: p.tickets.filter((t) => t.status === "QUEUED" || t.status === "CHANGES_REQUESTED").length,
    reviewCount: p.tickets.filter((t) => t.status === "HUMAN_REVIEW").length,
    shippedCount: p.shipped.length,
    ticketCount: p.tickets.length,
    updatedAt: p.updatedAt || Date.now()
  }));
}

function broadcastActiveState(store) {
  const active = getActiveProject(store);
  broadcast("state", {
    activeProjectId: active.id,
    projects: summarizeProjects(store),
    repoPath: active.repoPath,
    config: active.config,
    tickets: active.tickets,
    shipped: active.shipped,
    nextTicketSeq: active.nextTicketSeq
  });
}

function inspectRepoPackage(repoPath) {
  const pkgPath = path.join(repoPath, "package.json");
  if (!fs.existsSync(pkgPath)) return { tests: DEFAULT_TESTS.map((t) => ({ ...t })), idea: "" };
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const scripts = pkg.scripts || {};
    const detected = [];
    for (const key of Object.keys(scripts)) {
      if (key === "test" || key.startsWith("test:") || key.startsWith("lint")) {
        detected.push({ id: key.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), label: key, command: `npm run ${key}`, enabled: true });
      }
    }
    return {
      tests: detected.length > 0 ? detected : DEFAULT_TESTS.map((t) => ({ ...t })),
      idea: typeof pkg.description === "string" ? pkg.description : ""
    };
  } catch (_err) {
    return { tests: DEFAULT_TESTS.map((t) => ({ ...t })), idea: "" };
  }
}

function shipTicket(store, project, ticket, gitStatusLabel) {
  ticket.status = "SHIPPED";
  const nextTable = project.shipped.length + 1;
  const feature = {
    id: ticket.id,
    table: nextTable,
    title: ticket.title,
    summary: ticket.outputs?.builder || ticket.description || "Verified and shipped.",
    model: project.config.llm.model || "simulation-v1",
    testsPassed: ticket.testsPassed || ticket.tests || [],
    gitStatus: gitStatusLabel || "Ready to push",
    shippedAt: Date.now(),
    commentsCount: (ticket.comments || []).length
  };
  const existingIdx = project.shipped.findIndex((f) => f.id === ticket.id);
  if (existingIdx >= 0) project.shipped[existingIdx] = feature;
  else project.shipped.push(feature);
  project.lastPhase = "COMPLETE";
  project.updatedAt = Date.now();
  saveStore(store);
  broadcastActiveState(store);
  return feature;
}

async function runConfiguredTests(project, ticket) {
  const allowed = new Set(ticket.tests || []);
  const testsToRun = (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled && (allowed.size === 0 || allowed.has(t.id)));
  const results = [];
  for (const test of testsToRun) {
    const parts = test.command.split(/\s+/).filter(Boolean);
    if (parts[0] !== "npm" && parts[0] !== "node") {
      results.push({ id: test.id, label: test.label, ok: false, output: "Only npm/node commands allowed" });
      continue;
    }
    try {
      const { stdout } = await execFileAsync(parts[0], parts.slice(1), { cwd: project.repoPath || ROOT });
      results.push({ id: test.id, label: test.label, ok: true, output: stdout.trim().slice(-240) });
    } catch (err) {
      results.push({ id: test.id, label: test.label, ok: false, output: String(err.stderr || err.stdout || err.message).slice(-240) });
    }
  }
  return results;
}

async function executeTicketPipeline(projectId, ticketId) {
  const store = loadStore();
  const project = getActiveProject(store, projectId);
  const ticket = project.tickets.find((t) => t.id === ticketId);
  if (!ticket) return;

  const model = project.config.llm.model || "simulation-v1";
  ticket.status = "PLANNING";
  ticket.outputs = ticket.outputs || {};
  project.lastPhase = "PROMPT_THINKING";
  project.updatedAt = Date.now();
  saveStore(store);
  broadcastActiveState(store);

  const emitAgent = (agentId, state, message, layer) => {
    broadcast("agent", createEventPayload(agentId, state, message, { layer, model, ticketId: ticket.id }));
  };

  try {
    emitAgent("orchestrator", "THINKING", `Planning ${ticket.id}: ${ticket.title}`, "PROSE");
    const plan = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "orchestrator", ticket, priorOutputs: ticket.outputs, projectIdea: project.config.projectIdea });
    ticket.outputs.orchestrator = plan.output;
    await delay(250);

    emitAgent("orchestrator", "WALKING", `Assigning ${ticket.id} to Researcher`, "CODEBASE");
    ticket.status = "RESEARCHING";
    project.lastPhase = "RESEARCH_WORKING";
    saveStore(store);
    broadcastActiveState(store);
    const resOut = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "researcher", ticket, priorOutputs: ticket.outputs, projectIdea: project.config.projectIdea });
    ticket.outputs.researcher = resOut.output;
    emitAgent("researcher", "WORKING", resOut.output, "CODEBASE");
    await delay(300);

    ticket.status = "BUILDING";
    project.lastPhase = "BUILD_WORKING";
    saveStore(store);
    broadcastActiveState(store);
    const bldOut = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "builder", ticket, priorOutputs: ticket.outputs, projectIdea: project.config.projectIdea });
    ticket.outputs.builder = bldOut.output;
    emitAgent("builder", "WORKING", bldOut.output, "STATIC_ANALYSIS");
    await delay(320);

    ticket.status = "VERIFYING";
    project.lastPhase = "REVIEW_WORKING";
    saveStore(store);
    broadcastActiveState(store);
    emitAgent("reviewer", "WORKING", `Running ${ticket.id} tests in ${path.basename(project.repoPath)}`, "VERIFICATION");
    const testResults = await runConfiguredTests(project, ticket);
    ticket.testResults = testResults;
    ticket.testsPassed = testResults.filter((r) => r.ok).map((r) => r.id);
    const revOut = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "reviewer", ticket, priorOutputs: { ...ticket.outputs, testResults }, projectIdea: project.config.projectIdea });
    ticket.outputs.reviewer = revOut.output;

    if (testResults.some((r) => !r.ok)) {
      ticket.status = "CHANGES_REQUESTED";
      project.lastPhase = "BUILD_WORKING";
      project.updatedAt = Date.now();
      saveStore(store);
      const firstFail = testResults.find((r) => !r.ok);
      emitAgent("reviewer", "ERROR", `Test failed (${firstFail.label}): ${firstFail.output.replace(/\s+/g, " ").slice(0, 120)}`, "VERIFICATION");
      broadcastActiveState(store);
      return;
    }

    const mustStop = project.config.humanReviewPolicy === "always"
      || (project.config.humanReviewPolicy === "flagged" && ticket.requireHumanReview);

    if (mustStop) {
      ticket.status = "HUMAN_REVIEW";
      project.lastPhase = "HUMAN_REVIEW";
      project.updatedAt = Date.now();
      saveStore(store);
      emitAgent("reviewer", "THINKING", `${ticket.id} passed tests — awaiting human review`, "HUMAN_REVIEW");
      broadcastActiveState(store);
      return;
    }

    emitAgent("reviewer", "DONE", `All ${testResults.length} test(s) passed for ${ticket.id}`, "VERIFICATION");
    await delay(250);
    shipTicket(store, project, ticket, "Ready to push");
    emitAgent("orchestrator", "DONE", `${ticket.id} shipped to Seating area`, "HUMAN_REVIEW");
  } catch (err) {
    ticket.status = "CHANGES_REQUESTED";
    ticket.comments.push({ author: "System", text: `Execution error: ${err.message}`, ts: Date.now() });
    project.updatedAt = Date.now();
    saveStore(store);
    emitAgent("reviewer", "ERROR", err.message, "VERIFICATION");
    broadcastActiveState(store);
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

  if (req.method === "GET" && url.pathname.startsWith("/assets/fonts/") && url.pathname.endsWith(".ttf")) {
    const fileName = path.basename(url.pathname);
    const full = path.join(ROOT, "assets", "fonts", fileName);
    if (fs.existsSync(full)) {
      res.writeHead(200, { "content-type": "font/ttf", "cache-control": "public, max-age=86400" });
      res.end(fs.readFileSync(full));
      return;
    }
    res.writeHead(404);
    res.end("Font not found");
    return;
  }

  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": connected\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    const store = loadStore();
    const active = getActiveProject(store, url.searchParams.get("projectId"));
    const git = await getGitStatus(active.repoPath);
    sendJson(res, 200, {
      activeProjectId: active.id,
      projects: summarizeProjects(store),
      repoPath: active.repoPath,
      config: active.config,
      tickets: active.tickets,
      shipped: active.shipped,
      nextTicketSeq: active.nextTicketSeq,
      providers: LLM_PROVIDERS,
      git
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/projects") {
    sendJson(res, 200, { ok: true, activeProjectId: loadStore().activeProjectId, projects: summarizeProjects(loadStore()) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/projects") {
    try {
      const body = await readJsonBody(req);
      const repoPath = body.repoPath ? path.resolve(String(body.repoPath).trim()) : ROOT;
      if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
        sendJson(res, 400, { ok: false, error: `Repository folder not found: ${repoPath}` });
        return;
      }
      const detected = inspectRepoPackage(repoPath);
      const store = loadStore();
      const project = createProjectRecord({
        kitchenName: body.name || path.basename(repoPath),
        repoPath,
        theme: body.theme || "the-french-laundry",
        projectIdea: body.projectIdea || detected.idea || `Imported repo from ${repoPath}`,
        tests: Array.isArray(body.tests) && body.tests.length > 0 ? body.tests : detected.tests,
        tickets: [],
        shipped: [],
        nextTicketSeq: 1
      });
      store.projects.push(project);
      if (body.select !== false) store.activeProjectId = project.id;
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath);
      sendJson(res, 201, { ok: true, project: summarizeProjects(store).find((p) => p.id === project.id), git, tests: project.config.tests });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const selectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/select$/);
  if (req.method === "POST" && selectMatch) {
    const store = loadStore();
    const target = store.projects.find((p) => p.id === selectMatch[1]);
    if (!target) { sendJson(res, 404, { ok: false, error: "Project not found" }); return; }
    store.activeProjectId = target.id;
    saveStore(store);
    broadcastActiveState(store);
    const git = await getGitStatus(target.repoPath);
    sendJson(res, 200, { ok: true, activeProjectId: target.id, config: target.config, tickets: target.tickets, shipped: target.shipped, git });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      project.config = { ...project.config, ...body };
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, 200, { ok: true, config: project.config });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tickets") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const id = `TKT-${String(project.nextTicketSeq).padStart(3, "0")}`;
      project.nextTicketSeq += 1;
      const ticket = {
        id,
        title: String(body.title || "Untitled Task").trim(),
        description: String(body.description || "").trim(),
        priority: String(body.priority || "NORMAL").toUpperCase(),
        requireHumanReview: Boolean(body.requireHumanReview),
        status: "QUEUED",
        tests: Array.isArray(body.tests) && body.tests.length > 0 ? body.tests : project.config.tests.filter((t) => t.enabled).map((t) => t.id),
        comments: body.comment ? [{ author: "User", text: String(body.comment).trim(), ts: Date.now() }] : [],
        outputs: {}
      };
      project.tickets.unshift(ticket);
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, 201, { ok: true, projectId: project.id, ticket });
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
      const project = getActiveProject(store, body.projectId);
      const ticket = project.tickets.find((t) => t.id === commentMatch[1]);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      ticket.comments.push({ author: String(body.author || "User"), text: String(body.text || "").trim(), ts: Date.now() });
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, 200, { ok: true, ticket });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const executeMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/execute$/);
  if (req.method === "POST" && executeMatch) {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    const ticket = project.tickets.find((t) => t.id === executeMatch[1]);
    if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
    executeTicketPipeline(project.id, ticket.id);
    sendJson(res, 202, { ok: true, projectId: project.id, ticketId: ticket.id });
    return;
  }

  const reviewMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/review$/);
  if (req.method === "POST" && reviewMatch) {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const ticket = project.tickets.find((t) => t.id === reviewMatch[1]);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      if (body.comment) {
        ticket.comments.push({ author: "Human Reviewer", text: String(body.comment).trim(), ts: Date.now() });
      }
      if (body.decision === "approve") {
        const feature = shipTicket(store, project, ticket, "Approved (ready to push)");
        broadcast("agent", createEventPayload("orchestrator", "DONE", `Approved ${ticket.id} — shipped to Seating area`, { layer: "HUMAN_REVIEW", model: project.config.llm.model, ticketId: ticket.id }));
        sendJson(res, 200, { ok: true, ticket, feature });
      } else {
        ticket.status = "CHANGES_REQUESTED";
        project.lastPhase = "BUILD_WORKING";
        project.updatedAt = Date.now();
        saveStore(store);
        broadcast("agent", createEventPayload("builder", "WORKING", `Changes requested on ${ticket.id}: ${body.comment || "See review notes"}`, { layer: "STATIC_ANALYSIS", model: project.config.llm.model, ticketId: ticket.id }));
        broadcastActiveState(store);
        sendJson(res, 200, { ok: true, ticket });
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/git/status") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    sendJson(res, 200, await getGitStatus(project.repoPath));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tests/run") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const tests = Array.isArray(project.config.tests) ? project.config.tests : DEFAULT_TESTS;
      const selected = body.testId
        ? tests.filter((t) => t.id === body.testId)
        : tests.filter((t) => t.enabled !== false);
      const results = [];
      for (const test of selected) {
        const parts = String(test.command || "").trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0 || (parts[0] !== "npm" && parts[0] !== "node")) {
          results.push({ id: test.id, label: test.label, command: test.command, ok: false, output: "Only npm or node commands are allowed." });
          continue;
        }
        try {
          const { stdout, stderr } = await execFileAsync(parts[0], parts.slice(1), { cwd: project.repoPath || ROOT });
          results.push({ id: test.id, label: test.label, command: test.command, ok: true, output: String(stdout || stderr || "Passed").trim().slice(-600) });
        } catch (err) {
          results.push({ id: test.id, label: test.label, command: test.command, ok: false, output: String(err.stderr || err.stdout || err.message).trim().slice(-600) });
        }
      }
      sendJson(res, 200, { ok: true, repoPath: project.repoPath, results });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/push") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const result = await pushToRemote({
        repoPath: project.repoPath,
        remote: body.remote || project.config.git.remote,
        branch: body.branch || project.config.git.branch,
        remoteUrl: body.remoteUrl || project.config.git.remoteUrl,
        message: body.message || `${project.config.git.commitPrefix || "feat:"} update workspace`
      });
      if (result.ok && result.pushed) {
        project.shipped.forEach((f) => { f.gitStatus = `Pushed (${result.remote}/${result.branch})`; });
        saveStore(store);
        broadcastActiveState(store);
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
  console.log(`Kitchen Dashboard listening at http://127.0.0.1:${PORT}/`);
});
