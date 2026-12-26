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
