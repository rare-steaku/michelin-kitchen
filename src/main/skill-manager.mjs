import fs from "node:fs";
import path from "node:path";
import { AGENT_IDS, isSafeSkillId } from "../shared/protocol.mjs";
import { atomicWriteJson, resolveKitchenDataDir, resolveSkillMdPath, resolveSkillsDir, safeReadJson } from "./runtime-utils.mjs";

const SKILLS_DIR = resolveSkillsDir();
const METRICS_FILE = process.env.KITCHEN_DATA_DIR
  ? path.join(resolveKitchenDataDir(), "skill-metrics.json")
  : path.join(process.cwd(), ".agents", "skill-metrics.json");
const CONFIG_FILE = path.join(resolveKitchenDataDir(), "skills-config.json");

function stripFrontmatterAndCompress(text) {
  return String(text || "")
    .replace(/^---\n[\s\S]*?\n---\n?/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function loadSkillPromptSections(skills, maxChars, { compactPointers = false, maxItems } = {}) {
  const ids = [];
  const sections = [];
  const seen = new Set();
  const limit = Number.isFinite(Number(maxItems)) && Number(maxItems) > 0
    ? Math.floor(Number(maxItems))
    : (compactPointers ? 4 : 6);
  for (const s of skills) {
    if (!s || seen.has(s.id) || ids.length >= limit) continue;
    seen.add(s.id);
    if (compactPointers) {
      ids.push(s.id);
      const shortDesc = String(s.description || "").replace(/\s+/g, " ").trim().slice(0, 110);
      sections.push(`- ${s.id}: ${shortDesc} (.agents/skills/${s.id}/SKILL.md)`);
      continue;
    }
    try {
      const raw = fs.readFileSync(s.skillPath, "utf8");
      const content = stripFrontmatterAndCompress(raw).slice(0, maxChars);
      ids.push(s.id);
      sections.push(`### Skill: ${s.id}\n${content}`);
    } catch (_err) {
      continue;
    }
  }
  return { ids, combinedPrompt: sections.join("\n\n") };
}

function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return { description: "", name: "" };
  const descMatch = m[1].match(/^description:\s*(.+)$/m);
  const nameMatch = m[1].match(/^name:\s*(.+)$/m);
  return {
    name: nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "").replace(/\\"/g, '"') : "",
    description: descMatch ? descMatch[1].trim().replace(/^["']|["']$/g, "").replace(/\\"/g, '"') : ""
  };
}

export function listInstalledSkills() {
  const metrics = safeReadJson(METRICS_FILE, {});
  const config = safeReadJson(CONFIG_FILE, { disabled: [], assignments: {} });
  const disabled = new Set(config.disabled || []);
  const assignments = config.assignments || {};

  if (!fs.existsSync(SKILLS_DIR)) return [];
  const items = [];
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sdir = path.join(SKILLS_DIR, entry.name);
    const skillMd = resolveSkillMdPath(sdir);
    if (!skillMd) continue;
    const text = fs.readFileSync(skillMd, "utf8");
    const fm = parseFrontmatter(text);
    const stat = metrics[entry.name] || { runs: 0, passed: 0, reverted: 0, lastUsed: "never" };
    items.push({
      id: entry.name,
      name: fm.name || entry.name,
      description: fm.description || "Installed agent skill.",
      enabled: !disabled.has(entry.name),
      agents: Array.isArray(assignments[entry.name]) ? assignments[entry.name] : [],
      runs: Number(stat.runs || 0),
      passed: Number(stat.passed || 0),
      reverted: Number(stat.reverted || 0),
      passRate: stat.runs > 0 ? Math.round((stat.passed / stat.runs) * 100) : null,
      lastUsed: stat.lastUsed || "never",
      lines: text.split("\n").length,
      skillPath: skillMd
    });
  }
  items.sort((a, b) => (b.runs - a.runs) || a.id.localeCompare(b.id));
  return items;
}

export function getSkillDetail(skillId) {
  const raw = String(skillId || "").trim();
  if (!isSafeSkillId(raw)) return null;
  const sdir = path.resolve(SKILLS_DIR, raw);
  if (!sdir.startsWith(path.resolve(SKILLS_DIR) + path.sep)) return null;
  const skillMd = resolveSkillMdPath(sdir);
  if (!skillMd) return null;
  const content = fs.readFileSync(skillMd, "utf8");
  return { id: raw, content, lines: content.split("\n").length };
}

export function toggleSkillEnabled(skillId, enabled) {
  const raw = String(skillId || "").trim();
  if (!isSafeSkillId(raw)) throw new Error("Invalid skill ID.");
  const config = safeReadJson(CONFIG_FILE, { disabled: [], assignments: {} });
  const set = new Set(config.disabled || []);
  if (enabled) set.delete(raw);
  else set.add(raw);
  config.disabled = Array.from(set).sort();
  atomicWriteJson(CONFIG_FILE, config);
  return { ok: true, id: raw, enabled: !set.has(raw) };
}

export function assignSkillAgents(skillId, agents) {
  const raw = String(skillId || "").trim();
  if (!isSafeSkillId(raw)) throw new Error("Invalid skill ID.");
  const allowed = new Set(AGENT_IDS);
  const config = safeReadJson(CONFIG_FILE, { disabled: [], assignments: {} });
  config.assignments = config.assignments || {};
  config.assignments[raw] = Array.isArray(agents)
    ? Array.from(new Set(agents.map((a) => String(a).toLowerCase()).filter((a) => allowed.has(a))))
    : [];
  atomicWriteJson(CONFIG_FILE, config);
  return { ok: true, id: raw, agents: config.assignments[raw] };
}

export function recordSkillUsage(skillIds, passed) {
  if (!Array.isArray(skillIds) || skillIds.length === 0) return;
  const metrics = safeReadJson(METRICS_FILE, {});
  const today = new Date().toISOString().slice(0, 10);
  for (const rawId of skillIds) {
    const id = path.basename(String(rawId || ""));
    if (!id) continue;
    const prev = metrics[id] || { runs: 0, passed: 0, reverted: 0, lastUsed: today };
    prev.runs = Number(prev.runs || 0) + 1;
    if (passed) prev.passed = Number(prev.passed || 0) + 1;
    else prev.reverted = Number(prev.reverted || 0) + 1;
    prev.lastUsed = today;
    metrics[id] = prev;
  }
  atomicWriteJson(METRICS_FILE, metrics);
}

export function getAssignedSkillContext(agentId) {
  const target = String(agentId || "").toLowerCase();
  const skills = listInstalledSkills().filter((s) => s.enabled && s.agents.includes(target));
  return {
    agentId: target,
    ...loadSkillPromptSections(skills, 1400)
  };
}

const ROLE_DEFAULT_SKILLS = Object.freeze({
  orchestrator: ["reframe", "sharpen"],
  researcher: ["research", "codebase-design"],
  builder: ["tdd", "codebase-design"],
  reviewer: ["michelin-verify", "code-review"]
});

const KEYWORD_SKILL_RULES = Object.freeze([
  { re: /\b(?:bug|fix|broken|error|crash|fail|slow|diagnos|debug|hang|stuck)\b/i, skills: ["diagnosing-bugs"], roles: ["researcher", "builder", "reviewer"] },
  { re: /\b(?:ui|ux|design|style|theme|color|palette|css|layout|visual|pixel|graphics|canvas|typography|button|modal|screen|dashboard)\b/i, skills: ["unslop", "frontend-design", "color-expert", "prototype"], roles: ["orchestrator", "builder", "reviewer"] },
  { re: /\b(?:test|spec|verify|tdd|assert|coverage|e2e|walkthrough)\b/i, skills: ["tdd", "michelin-verify"], roles: ["builder", "reviewer"] },
  { re: /\b(?:architect|refactor|module|boundary|seam|interface|clean|structure)\b/i, skills: ["codebase-design"], roles: ["orchestrator", "researcher", "builder"] },
  { re: /\b(?:doc|readme|guide|explain|plain|onboarding)\b/i, skills: ["in-your-own-words"], roles: ["orchestrator", "builder"] },
  { re: /\b(?:research|scrape|api|integrat|competitor|compare|investigat)\b/i, skills: ["research"], roles: ["researcher", "orchestrator"] }
]);

export function getRelevantSkillContext(agentId, ticket = null, project = null) {
  const target = String(agentId || "").toLowerCase();
  const enabledSkills = listInstalledSkills().filter((s) => s.enabled);
  const byId = new Map(enabledSkills.map((s) => [s.id, s]));
  const manual = enabledSkills.filter((s) => s.agents.includes(target));
  const manualIds = manual.map((s) => s.id);
  const autoMatchEnabled = project?.config?.autoMatchSkills !== false;
  const chosen = [];
  const chosenSet = new Set();
  const autoMatchedIds = [];

  for (const s of manual) {
    if (chosen.length >= 6) break;
    chosen.push(s);
    chosenSet.add(s.id);
  }

  if (autoMatchEnabled) {
    const isFoundationStage = Boolean(project && Array.isArray(project.shipped) && project.shipped.length === 0);
    if (isFoundationStage && ["orchestrator", "builder", "reviewer"].includes(target)) {
      for (const sid of ["unslop", "frontend-design"]) {
        if (chosen.length >= 4 || chosenSet.has(sid) || !byId.has(sid)) continue;
        chosen.push(byId.get(sid));
        chosenSet.add(sid);
        autoMatchedIds.push(sid);
      }
    }
    const ticketText = [String(ticket?.title || ""), String(ticket?.description || "")].join(" ").trim();
    const haystack = ticketText || String(project?.config?.projectIdea || "");

    for (const rule of KEYWORD_SKILL_RULES) {
      if (!rule.roles.includes(target) || !rule.re.test(haystack)) continue;
      for (const sid of rule.skills) {
        if (chosen.length >= 4 || chosenSet.has(sid) || !byId.has(sid)) continue;
        chosen.push(byId.get(sid));
        chosenSet.add(sid);
        autoMatchedIds.push(sid);
      }
    }

    const defaults = ROLE_DEFAULT_SKILLS[target] || [];
    for (const sid of defaults) {
      if (chosen.length >= 2 || chosenSet.has(sid) || !byId.has(sid)) continue;
      chosen.push(byId.get(sid));
      chosenSet.add(sid);
      autoMatchedIds.push(sid);
    }
  }

  return {
    agentId: target,
    ...loadSkillPromptSections(chosen, 950),
    manualIds,
    autoMatchedIds
  };
}

export function collectCombinedSkillContext(ticket, project, roles = AGENT_IDS, options = {}) {
  const byRole = {};
  const uniqueSkills = [];
  const idSet = new Set();
  const enabledById = new Map(listInstalledSkills().filter((s) => s.enabled).map((s) => [s.id, s]));
  for (const role of roles) {
    const ctx = getRelevantSkillContext(role, ticket, project);
    byRole[role] = ctx.ids;
    for (const id of ctx.ids) {
      if (idSet.has(id)) continue;
      idSet.add(id);
      const skill = enabledById.get(id);
      if (skill) uniqueSkills.push(skill);
    }
  }
  const compactPointers = options.compactPointers === true;
  const maxChars = Number(options.maxChars || 680);
  const loaded = loadSkillPromptSections(uniqueSkills, maxChars, { compactPointers, maxItems: options.maxSkills });
  return {
    ids: loaded.ids,
    byRole,
    combinedPrompt: loaded.combinedPrompt
  };
}

export function getAgentSkillConnections() {
  const out = {};
  for (const role of AGENT_IDS) {
    const ctx = getAssignedSkillContext(role);
    const autoCtx = getRelevantSkillContext(role, null, null);
    out[role] = {
      agentId: role,
      skillCount: ctx.ids.length,
      skillIds: ctx.ids,
      autoSkillIds: autoCtx.autoMatchedIds,
      promptPreview: ctx.combinedPrompt || `Auto-matches relevant skills on run (${autoCtx.autoMatchedIds.join(", ") || "none"}). Check boxes below to pin extra SKILL.md rules.`
    };
  }
  return out;
}
