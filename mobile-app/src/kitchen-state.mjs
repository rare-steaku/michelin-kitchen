export function deriveAgentStates(state) {
  const agents = {
    orchestrator: { label: "IDLE", active: false },
    researcher: { label: "IDLE", active: false },
    builder: { label: "IDLE", active: false },
    reviewer: { label: "IDLE", active: false }
  };
  const tickets = Array.isArray(state && state.tickets) ? state.tickets : [];
  for (const t of tickets) {
    if (!t || !t.status) continue;
    const detail = String(t.liveActivity || t.id || "").slice(0, 38);
    if (t.status === "PLANNING") {
      agents.orchestrator = { label: `WORKING: ${detail}`, active: true };
    } else if (t.status === "RESEARCHING") {
      agents.researcher = { label: `WORKING: ${detail}`, active: true };
    } else if (t.status === "BUILDING" || t.status === "WAITING_ANTIGRAVITY") {
      agents.builder = { label: `WORKING: ${detail}`, active: true };
    } else if (t.status === "VERIFYING") {
      agents.reviewer = { label: `WORKING: ${detail}`, active: true };
    } else if (t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED") {
      if (!agents.reviewer.active) {
        agents.reviewer = { label: `REVIEW: ${t.id}`, active: true };
      }
    } else if (t.status === "CHANGES_REQUESTED") {
      if (!agents.builder.active && agents.builder.label === "IDLE") {
        agents.builder = { label: `REVISE: ${t.id}`, active: false };
      }
    }
  }
  const anyActive = Object.values(agents).some((a) => a.active);
  if (!anyActive) {
    const shipped = Array.isArray(state && state.shipped) ? state.shipped : [];
    const latestShipped = tickets.find((t) => t && t.status === "SHIPPED") || shipped[0] || null;
    if (latestShipped && latestShipped.id) {
      agents.orchestrator = { label: `READY · ${latestShipped.id} SHIPPED`, active: false };
    }
  }
  return agents;
}

export function selectRunnableTestTarget(runnables) {
  const files = Array.isArray(runnables && runnables.testFiles) ? runnables.testFiles : [];
  if (files.length > 0) {
    return { kind: "all-tests", target: "", label: `all-tests (${files.length} file(s))` };
  }
  const scripts = Array.isArray(runnables && runnables.scripts) ? runnables.scripts : [];
  const preferred = ["verify", "test", "test:all", "test:runtime"];
  for (const name of preferred) {
    const found = scripts.find((s) => s && s.name === name);
    if (found) return { kind: "script", target: found.name, label: `npm run ${found.name}` };
  }
  const fallback = scripts.find((s) => s && /^(?:verify|test|check|lint)/i.test(s.name));
  if (fallback) {
    return { kind: "script", target: fallback.name, label: `npm run ${fallback.name}` };
  }
  return null;
}

export function extractAuditBadge(state) {
  let raw = state && state.lastAudit && typeof state.lastAudit.score === "number" ? state.lastAudit : null;
  if (!raw && state && Array.isArray(state.auditHistory) && state.auditHistory.length > 0) {
    const tail = state.auditHistory[state.auditHistory.length - 1];
    if (tail && typeof tail.score === "number") raw = tail;
  }
  if (!raw && state && Array.isArray(state.projects)) {
    const activeProj = state.projects.find((p) => p && p.id === state.activeProjectId);
    if (activeProj && activeProj.lastAudit && typeof activeProj.lastAudit.score === "number") {
      raw = activeProj.lastAudit;
    }
  }
  if (!raw) {
    return { visible: false, score: null, grade: "", label: "", title: "", tone: "" };
  }
  const score = Math.max(0, Math.min(100, Math.round(Number(raw.score))));
  const grade = String(raw.grade || "-").slice(0, 4);
  const tone = score >= 92 ? "on" : (score >= 75 ? "warn" : "off");
  return {
    visible: true,
    score,
    grade,
    label: `AUDIT ${score} ${grade}`,
    title: `Self-Audit ${score}/100 (Grade ${grade})`,
    tone
  };
}

export function filterMobileTickets(tickets, query, statusFilter) {
  const list = Array.isArray(tickets) ? tickets : [];
  const q = String(query || "").trim().toLowerCase();
  const key = String(statusFilter || "all").toLowerCase();
  return list.filter((t) => {
    if (!t) return false;
    const st = String(t.status || "");
    if (key === "queued" && st !== "QUEUED" && st !== "CHANGES_REQUESTED") return false;
    if (key === "running" && !["PLANNING", "RESEARCHING", "BUILDING", "VERIFYING", "WAITING_ANTIGRAVITY"].includes(st)) return false;
    if (key === "review" && st !== "HUMAN_REVIEW" && st !== "APPROVAL_NEEDED") return false;
    if (key === "shipped" && st !== "SHIPPED") return false;
    if (!q) return true;
    const hay = [
      t.id,
      t.title,
      t.description,
      t.status,
      t.priority,
      ...(Array.isArray(t.comments) ? t.comments.map((c) => (c && c.text) || "") : [])
    ].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(q);
  });
}
