import fs from "node:fs";
import path from "node:path";
import { createDefaultConfig } from "../shared/protocol.mjs";

const DATA_DIR = path.join(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "workspace-state.json");

function createSeedTickets() {
  return [
    {
      id: "TKT-001",
      title: "Fix root-cause timer flicker",
      description: "Eliminate delayed state release timers by synchronizing renderer and main state transitions through shared/protocol.mjs.",
      priority: "HIGH",
      requireHumanReview: false,
      status: "QUEUED",
      tests: ["boundaries", "statechart", "runtime"],
      comments: [
        { author: "User", text: "Do not add setTimeout(..., 0) workarounds; fix the shared transition contract.", ts: Date.now() - 120000 }
      ],
      outputs: {}
    },
    {
      id: "TKT-002",
      title: "Add human approval gate for releases",
      description: "Stop flagged tasks at the Reviewer station for explicit human approval or change requests before shipping to the seating area.",
      priority: "HIGH",
      requireHumanReview: true,
      status: "QUEUED",
      tests: ["statechart", "runtime"],
      comments: [
        { author: "User", text: "Make sure rejected tasks keep reviewer comments and route back to Builder.", ts: Date.now() - 60000 }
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
      summary: "High-DPI text overlay on a 320x180 pixel canvas with cached offscreen sprites and four specialized agent stations.",
      model: "simulation-v1",
      testsPassed: ["boundaries", "statechart", "runtime"],
      gitStatus: "LOCAL (draft-v1)",
      shippedAt: Date.now() - 3600000,
      commentsCount: 1
    }
  ];
}

export function loadStore() {
  if (!fs.existsSync(STATE_FILE)) {
    const initial = {
      config: createDefaultConfig(),
      tickets: createSeedTickets(),
      shipped: createSeedShipped(),
      nextTicketSeq: 3
    };
    saveStore(initial);
    return initial;
  }
  const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  return {
    config: raw.config || createDefaultConfig(),
    tickets: Array.isArray(raw.tickets) ? raw.tickets : [],
    shipped: Array.isArray(raw.shipped) ? raw.shipped : [],
    nextTicketSeq: Number(raw.nextTicketSeq || 1)
  };
}

export function saveStore(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}
