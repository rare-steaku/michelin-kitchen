import fs from "node:fs";
import path from "node:path";
import { createDefaultConfig } from "../shared/protocol.mjs";

const DATA_DIR = process.env.KITCHEN_DATA_DIR ? path.resolve(process.env.KITCHEN_DATA_DIR) : path.join(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "workspace-state.json");
const START_EMPTY = /^(?:1|true|yes)$/i.test(String(process.env.KITCHEN_START_EMPTY || "").trim());

function createEmptyStore() {
  return { activeProjectId: "", projects: [] };
}

function createSeedTickets() {
  return [
    {
      id: "TKT-001",
      title: "Fix root-cause timer flicker",
      description: "Synchronize state transitions through shared/protocol.mjs instead of delayed timers.",
      priority: "HIGH",
      requireHumanReview: false,
      status: "QUEUED",
      tests: ["boundaries", "statechart", "runtime"],
      comments: [
        { author: "User", text: "Do not add zero-delay timers; fix the shared transition contract.", ts: Date.now() - 120000 }
      ],
      outputs: {}
    },
    {
      id: "TKT-002",
      title: "Verify human review approval gate",
      description: "Pause flagged tickets at Reviewer / QA until a human approves shipping or requests changes.",
      priority: "HIGH",
      requireHumanReview: true,
      status: "QUEUED",
      tests: ["statechart", "runtime"],
      comments: [
        { author: "User", text: "Route change requests back to Builder with notes.", ts: Date.now() - 60000 }
      ],
      outputs: {}
    }
  ];
}

function createSeedShipped() {
  return [
    {
      id: "TKT-000",
      table: 1,
      title: "Core Pixel Kitchen Visualizer",
      summary: "Crisp 320x180 pixel art scaled 3x with high-DPI Soul Knight style UI and six unique kitchens.",
      model: "simulation-v1",
      testsPassed: ["boundaries", "statechart", "runtime"],
      gitStatus: "Local v5.0",
      shippedAt: Date.now() - 3600000,
      commentsCount: 1
    }
  ];
}

export function createProjectRecord(input = {}) {
  const cfg = createDefaultConfig();
  const id = input.id || `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const rawName = String(input.kitchenName || input.name || "").trim();
  const displayName = rawName ? (/kitchen$/i.test(rawName) ? rawName : `${rawName} Kitchen`) : "Kitchen Dashboard";
  return {
    id,
    repoPath: input.repoPath ? path.resolve(String(input.repoPath)) : process.cwd(),
    config: {
      ...cfg,
      ...(input.config || {}),
      kitchenName: rawName,
      projectName: displayName,
      theme: input.theme || input.config?.theme || cfg.theme,
      projectIdea: input.projectIdea || input.config?.projectIdea || cfg.projectIdea,
      tests: Array.isArray(input.tests) ? input.tests : (input.config?.tests || cfg.tests)
    },
    tickets: Array.isArray(input.tickets) ? input.tickets : [],
    shipped: Array.isArray(input.shipped) ? input.shipped : [],
    nextTicketSeq: Number(input.nextTicketSeq || 1),
    lastPhase: "STANDBY",
    updatedAt: Date.now()
  };
}

function createSeedStore() {
  const mainProject = createProjectRecord({
    id: "proj-default",
    kitchenName: "Flagship",
    theme: "eleven-madison-park",
    repoPath: process.cwd(),
    tickets: [],
    shipped: [],
    nextTicketSeq: 1
  });
  return { activeProjectId: mainProject.id, projects: [mainProject] };
}

export function loadStore() {
  if (!fs.existsSync(STATE_FILE)) {
    const initial = START_EMPTY ? createEmptyStore() : createSeedStore();
    saveStore(initial);
    return initial;
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (_err) {
    const backupFile = `${STATE_FILE}.corrupt.${Date.now()}`;
    try { fs.renameSync(STATE_FILE, backupFile); } catch (_e) { }
    const recovered = START_EMPTY ? createEmptyStore() : createSeedStore();
    saveStore(recovered);
    return recovered;
  }

  if (Array.isArray(raw.projects)) {
    if (raw.projects.length === 0) {
      return createEmptyStore();
    }
    const activeId = raw.projects.some((p) => p.id === raw.activeProjectId) ? raw.activeProjectId : raw.projects[0].id;
    return { activeProjectId: activeId, projects: raw.projects };
  }

  const migrated = createProjectRecord({
    id: "proj-default",
    kitchenName: raw.config?.kitchenName || "Flagship",
    repoPath: process.cwd(),
    config: raw.config || createDefaultConfig(),
    tickets: Array.isArray(raw.tickets) ? raw.tickets : createSeedTickets(),
    shipped: Array.isArray(raw.shipped) ? raw.shipped : createSeedShipped(),
    nextTicketSeq: Number(raw.nextTicketSeq || 3)
  });
  const upgraded = { activeProjectId: migrated.id, projects: [migrated] };
  saveStore(upgraded);
  return upgraded;
}

export function getActiveProject(store, projectId) {
  if (!store || !Array.isArray(store.projects) || store.projects.length === 0) return null;
  const id = projectId || store.activeProjectId;
  return store.projects.find((p) => p.id === id) || store.projects[0] || null;
}

export function saveStore(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpFile = `${STATE_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpFile, STATE_FILE);
}
