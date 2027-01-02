import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "./runtime-utils.mjs";

export const RULES_FILENAME = "PRODUCTION_RULES.md";
const MAX_RULES_BYTES = 32768;

export const DEFAULT_PRODUCTION_RULES = `# PRODUCTION_RULES.md

Single source of truth for agent workflow, quality, and review gates (loaded automatically).

## 1. Mandatory 6-Stage Agent Workflow Harness
1. Research: read \`AGENTS.md\`, \`feature-map.json\`, and target modules before editing.
2. Design: respect module boundaries and follow \`DESIGN.md\` locked tokens.
3. Build: real persistence, validation, and empty/loading/error states — no stub controls.
4. Verify: run boundary lint, state-chart/fuzz, runtime, and unit tests until 100% green.
5. Functional Walkthrough & Anti-Slop Gate: inspect desktop (\`1440x900\`) and mobile (\`390x844\`) layouts, calm single-row headers, and crisp graphics with zero console errors. Follow \`DESIGN.md\` ban list (no purple/cyan gradients, gradient text, emoji chrome, placeholder copy, neon glow spam, or dead buttons).
6. Security: confirm \`.gitignore\` covers local runtime dirs and zero secrets exist before pushing.

## 2. Smart Auto-Approve vs. High-Risk Review
- Auto-approve routine changes once all checks pass.
- Pause for human review ONLY for: auth/security/secrets, DB migrations/irreversible data changes, billing/payments, destructive deletes/force-pushes, or production deploys.

## 3. Learned Guardrails
- Keep long descriptions/threads collapsible and visual grids dynamically scaled.
- Use clear, unambiguous form labels and keep Ticket #1 (foundation) on the strongest model.
- Report exact file/line details for security findings while skipping gitignored local dirs.
`;

const HIGH_RISK_RULES = Object.freeze([
  { id: "auth-security", label: "auth / security / permissions", re: /\b(?:auth(?:entication|orization)?|oauth|jwt|rbac|acl|password|credential|api\s+secret|client\s+secret|secret\s+key|secrets?\s+manager|env\s+secret|encrypt(?:ion)?|cors|csp|firewall|permission\s+policy|security\s+rule)\b/i },
  { id: "data-migration", label: "database schema / migration", re: /\b(?:schema\s+migration|drop\s+table|alter\s+table|truncate\s+table|database\s+migration|data\s+migration|irreversible)\b/i },
  { id: "payments-billing", label: "billing / payments", re: /\b(?:stripe\s+(?:api|webhook|checkout|billing|payment|key|integration)|billing|payment|checkout|charge|refund|invoice|subscription\s+billing|credit\s+card)\b/i },
  { id: "destructive-ops", label: "destructive delete / wipe", re: /\b(?:wipe\s+database|purge\s+all|delete\s+all\s+users|force\s+push|drop\s+database|reset\s+--hard)\b/i },
  { id: "prod-deploy", label: "production deploy / infra", re: /\b(?:deploy\s+to\s+production|terraform\s+apply|kubernetes\s+prod|dns\s+cutover|production\s+cutover)\b/i }
]);

export function resolveRulesPath(repoPath) {
  const root = path.resolve(repoPath || process.cwd());
  return path.join(root, RULES_FILENAME);
}

export function readProductionRules(repoPath) {
  const filePath = resolveRulesPath(repoPath);
  if (fs.existsSync(filePath)) {
    try {
      const content = fs.readFileSync(filePath, "utf8");
      const stat = fs.statSync(filePath);
      return {
        ok: true,
        exists: true,
        rulesExists: true,
        isDefault: false,
        filePath,
        fileName: RULES_FILENAME,
        content,
        updatedAt: stat.mtimeMs
      };
    } catch (_err) { }
  }
  return {
    ok: true,
    exists: false,
    rulesExists: false,
    isDefault: true,
    filePath,
    fileName: RULES_FILENAME,
    content: DEFAULT_PRODUCTION_RULES,
    updatedAt: 0
  };
}

export function saveProductionRules(repoPath, rawContent) {
  const content = String(rawContent || "").replace(/\r\n/g, "\n").trim();
  if (!content) {
    return { ok: false, error: "Production rules cannot be empty." };
  }
  if (Buffer.byteLength(content, "utf8") > MAX_RULES_BYTES) {
    return { ok: false, error: "Production rules exceed 32 KB limit." };
  }
  const filePath = resolveRulesPath(repoPath);
  atomicWriteFile(filePath, `${content}\n`);
  return {
    ok: true,
    exists: true,
    rulesExists: true,
    isDefault: false,
    filePath,
    fileName: RULES_FILENAME,
    content: `${content}\n`,
    updatedAt: Date.now()
  };
}

export function resetProductionRules(repoPath) {
  return saveProductionRules(repoPath, DEFAULT_PRODUCTION_RULES);
}

export function ensureProductionRulesFile(repoPath) {
  const root = path.resolve(repoPath || process.cwd());
  const filePath = resolveRulesPath(root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { ok: false, created: false, synced: false, exists: false, rulesExists: false, filePath, error: `Repository folder not found: ${root}` };
  }
  if (fs.existsSync(filePath)) {
    try {
      const existing = fs.readFileSync(filePath, "utf8");
      if (existing.trim().length > 0) {
        return { ok: true, created: false, synced: true, exists: true, rulesExists: true, filePath };
      }
    } catch (_err) {
      return { ok: true, created: false, synced: true, exists: true, rulesExists: true, filePath };
    }
  }
  const saved = saveProductionRules(root, DEFAULT_PRODUCTION_RULES);
  if (!saved.ok) {
    return { ok: false, created: false, synced: false, exists: fs.existsSync(filePath), rulesExists: fs.existsSync(filePath), filePath, error: saved.error };
  }
  return { ok: true, created: true, synced: true, exists: true, rulesExists: true, filePath };
}

export function appendLearnedRule(repoPath, rawRule, rawCategory = "General") {
  const ruleText = String(rawRule || "").replace(/[\r\n]+/g, " ").trim().slice(0, 420);
  if (!ruleText) {
    return { ok: false, error: "Learned rule text cannot be empty." };
  }
  const category = String(rawCategory || "General").replace(/[\r\n[\]]+/g, "").trim().slice(0, 40) || "General";
  const current = readProductionRules(repoPath);
  const existing = String(current.content || DEFAULT_PRODUCTION_RULES).trimEnd();
  const normalizedNeedle = ruleText.toLowerCase();
  if (existing.toLowerCase().includes(normalizedNeedle)) {
    return {
      ok: true,
      duplicate: true,
      filePath: current.filePath,
      content: existing + "\n",
      entry: `- **[${category}]** ${ruleText}`
    };
  }
  const entry = `- **[${category}]** ${ruleText}`;
  const heading = "## 6. Learned Guardrails (Never Repeat Past Issues)";
  const nextContent = existing.includes(heading)
    ? `${existing}\n${entry}`
    : `${existing}\n\n${heading}\n${entry}`;
  const saved = saveProductionRules(repoPath, nextContent);
  if (!saved.ok) return saved;
  return {
    ...saved,
    duplicate: false,
    entry
  };
}

export function assessModificationRisk(ticket, extraMeta = {}) {
  const reasons = [];
  if (extraMeta && extraMeta.risky) {
    const custom = String(extraMeta.riskReason || "").trim();
    reasons.push(custom || "flagged by agent for careful consideration");
  }
  const haystack = [
    String(ticket?.title || ""),
    String(ticket?.description || ""),
    Array.isArray(extraMeta?.modifiedFiles) ? extraMeta.modifiedFiles.join(" ") : ""
  ].join("\n").replace(/\bwork\s+authorization\b/gi, "work eligibility");

  for (const rule of HIGH_RISK_RULES) {
    if (rule.re.test(haystack)) {
      reasons.push(rule.label);
    }
  }
  const unique = Array.from(new Set(reasons));
  return {
    requiresReview: unique.length > 0,
    level: unique.length > 0 ? "high" : "low",
    reasons: unique
  };
}
