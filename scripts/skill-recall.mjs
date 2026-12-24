import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SKILLS_DIR = path.join(ROOT, ".agents", "skills");
const METRICS_PATH = path.join(ROOT, ".agents", "skill-metrics.json");
const query = (process.argv[2] || "").toLowerCase();

const metrics = fs.existsSync(METRICS_PATH)
  ? JSON.parse(fs.readFileSync(METRICS_PATH, "utf8"))
  : {};

const skills = [];
if (fs.existsSync(SKILLS_DIR)) {
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(SKILLS_DIR, entry.name, "SKILL.md");
    if (!fs.existsSync(skillFile)) continue;
    const text = fs.readFileSync(skillFile, "utf8");
    if (query && !entry.name.toLowerCase().includes(query) && !text.toLowerCase().includes(query)) {
      continue;
    }
    const stat = metrics[entry.name] || { runs: 0, passed: 0, reverted: 0, lastUsed: "never" };
    const passRate = stat.runs > 0 ? Math.round((stat.passed / stat.runs) * 100) : 0;
    const revertRate = stat.runs > 0 ? Math.round((stat.reverted / stat.runs) * 100) : 0;
    skills.push({
      id: entry.name,
      passRate,
      revertRate,
      runs: stat.runs,
      lastUsed: stat.lastUsed
    });
  }
}

skills.sort((a, b) => (b.passRate - a.passRate) || (b.runs - a.runs));

if (skills.length === 0) {
  console.log(`No skills matched query "${query}".`);
  process.exit(0);
}

for (const s of skills) {
  console.log(`${s.id} | runs=${s.runs} | pass=${s.passRate}% | revert=${s.revertRate}% | last=${s.lastUsed}`);
}
