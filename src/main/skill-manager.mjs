import fs from "node:fs";
import path from "node:path";

const SKILLS_DIR = path.join(process.cwd(), ".agents", "skills");
const METRICS_FILE = process.env.KITCHEN_DATA_DIR ? path.join(path.resolve(process.env.KITCHEN_DATA_DIR), "skill-metrics.json") : path.join(process.cwd(), ".agents", "skill-metrics.json");
const CONFIG_FILE = path.join(process.env.KITCHEN_DATA_DIR ? path.resolve(process.env.KITCHEN_DATA_DIR) : path.join(process.cwd(), "data"), "skills-config.json");

function readJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_err) {
    return fallback;
  }
  return fallback;
}

function isSafeSkillId(raw) {
  const s = String(raw || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s) && !s.includes("..");
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmpFile = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpFile, file);
}

function findSkillMd(skillDir) {
  const direct = path.join(skillDir, "SKILL.md");
  if (fs.existsSync(direct)) return direct;
  const nested = path.join(skillDir, "skills", path.basename(skillDir), "SKILL.md");
  if (fs.existsSync(nested)) return nested;
  return null;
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
  const metrics = readJson(METRICS_FILE, {});
  const config = readJson(CONFIG_FILE, { disabled: [], assignments: {} });
  const disabled = new Set(config.disabled || []);
  const assignments = config.assignments || {};

  if (!fs.existsSync(SKILLS_DIR)) return [];
  const items = [];
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sdir = path.join(SKILLS_DIR, entry.name);
    const skillMd = findSkillMd(sdir);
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
  const skillMd = findSkillMd(sdir);
  if (!skillMd) return null;
  const content = fs.readFileSync(skillMd, "utf8");
  return { id: raw, content, lines: content.split("\n").length };
}

export function toggleSkillEnabled(skillId, enabled) {
  const raw = String(skillId || "").trim();
  if (!isSafeSkillId(raw)) throw new Error("Invalid skill ID.");
  const config = readJson(CONFIG_FILE, { disabled: [], assignments: {} });
  const set = new Set(config.disabled || []);
  if (enabled) set.delete(raw);
  else set.add(raw);
  config.disabled = Array.from(set).sort();
  writeJson(CONFIG_FILE, config);
  return { ok: true, id: raw, enabled: !set.has(raw) };
}

export function assignSkillAgents(skillId, agents) {
  const raw = String(skillId || "").trim();
  if (!isSafeSkillId(raw)) throw new Error("Invalid skill ID.");
  const allowed = new Set(["orchestrator", "researcher", "builder", "reviewer"]);
  const config = readJson(CONFIG_FILE, { disabled: [], assignments: {} });
  config.assignments = config.assignments || {};
  config.assignments[raw] = Array.isArray(agents)
    ? Array.from(new Set(agents.map((a) => String(a).toLowerCase()).filter((a) => allowed.has(a))))
    : [];
  writeJson(CONFIG_FILE, config);
  return { ok: true, id: raw, agents: config.assignments[raw] };
}

export function recordSkillUsage(skillIds, passed) {
  if (!Array.isArray(skillIds) || skillIds.length === 0) return;
  const metrics = readJson(METRICS_FILE, {});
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
  writeJson(METRICS_FILE, metrics);
}

export function getAssignedSkillContext(agentId) {
  const target = String(agentId || "").toLowerCase();
  const skills = listInstalledSkills().filter((s) => s.enabled && s.agents.includes(target));
  const ids = [];
  const sections = [];
  for (const s of skills.slice(0, 6)) {
    try {
      const content = fs.readFileSync(s.skillPath, "utf8").trim().slice(0, 1400);
      ids.push(s.id);
      sections.push(`### Skill: ${s.id}\n${content}`);
    } catch (_err) {
      continue;
    }
  }
  return {
    agentId: target,
    ids,
    combinedPrompt: sections.join("\n\n")
  };
}

export function getAgentSkillConnections() {
  const roles = ["orchestrator", "researcher", "builder", "reviewer"];
  const out = {};
  for (const role of roles) {
    const ctx = getAssignedSkillContext(role);
    out[role] = {
      agentId: role,
      skillCount: ctx.ids.length,
      skillIds: ctx.ids,
      promptPreview: ctx.combinedPrompt || "No skills assigned to this agent yet. Toggle checkboxes below to attach SKILL.md instructions."
    };
  }
  return out;
}
