import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "./runtime-utils.mjs";

export const RULES_FILENAME = "PRODUCTION_RULES.md";
const MAX_RULES_BYTES = 32768;

export const DEFAULT_PRODUCTION_RULES = `# Production Rules & Agent Workflow Harness

Edit these rules directly in Kitchen Dashboard (Tools -> Rules) or in this file. Every agent run loads this workflow harness automatically.

## 1. Mandatory 6-Stage Agent Workflow Harness
1. **Research & Map:** Read \`AGENTS.md\`, \`feature-map.json\`, and existing modules before editing. Understand user intent beyond the bare sentence.
2. **Design & Architecture:** Plan modular boundaries, shared contracts, clean state transitions, graphics craft, and calm uncluttered visual hierarchy before writing code.
3. **Build End-to-End:** Implement complete, production-grade features — real persistence, input validation, empty/loading/error states, handcrafted pixel/vector graphics (never boxy placeholder rectangles), and spacious, calm UI craft.
4. **Verification Pyramid:** Run \`lint:boundaries\`, state-chart/fuzz tests, runtime tests, and unit tests in \`test/\` until 100% green.
5. **Mandatory Functional Walkthrough & Self-Audit:** Actively inspect your own work as a demanding paying user BEFORE declaring done:
   - **Graphics Craft Gate:** Custom \`<canvas>\` / pixel-art scenes MUST use handcrafted multi-color sprite matrices (16×16+ with dark ink outlines, shading, highlights, animated multi-frame characters, layered architectural depth, rugs/plants/lighting/props) and fill 100% of the stage width responsively with zero empty letterbox side margins.
   - **Calm UI Hierarchy Gate ("Anti-Busy"):** Keep the top header to **1 clean row** (brand, primary navigation, 1 compact status indicator, max 1 primary CTA). Never duplicate theme/world controls, never permanently stack hero canvas + station strips + KPI cards + 6+ tabs simultaneously above the fold, and move diagnostics/secondary tools into focused views or modals.
   - Check for clipped/truncated text, misaligned form grids, duplicate button labels, vague copy, unstyled native inputs, and overflowing tables at \`1440×900\`, \`1280×800\`, \`1024×768\`, and \`390×844\` mobile.
   - Verify dynamic scaling layouts (never hardcode small display caps that break when item counts grow), collapsible long text, and cross-view data consistency (e.g., card values matching detail/summary views).
   - Verify every button, modal, calendar/navigation control, and frontend \`fetch("/api/...")\` call maps to a working handler with zero console/page/network errors.
6. **Pre-Push Security & Hygiene Gate:** Confirm \`.gitignore\` covers local runtime dirs (\`.data/\`, \`data/\`, \`.env\`, \`desktop/dist/\`), zero leaked secrets exist, and the repo is ready to push cleanly.

## 2. Engineering Architecture & Root-Cause Discipline
- Fix root causes directly — never add zero-delay timer hacks (\`setTimeout(..., 0)\`) or band-aids.
- Respect module boundaries and keep shared contracts in a single source of truth.
- Never hardcode secrets, tokens, external CDN links in local apps, or personal absolute paths.

## 3. Continuous Iteration Mindset
- Keep pushing the product beyond the minimum ask: research best practices for the domain, polish rough edges proactively, and keep the app feeling fresh and pay-worthy.
- Do not wait for the user to point out obvious UX, wording, layout, or push-readiness bugs — catch and fix them during Stage 5.

## 4. Smart Auto-Approve vs. Careful Consideration
- Auto-approve and ship routine verified changes automatically once all 6 stages pass.
- Flag a ticket for human review ONLY when it modifies high-risk areas requiring careful consideration:
  - Authentication, authorization, credentials, or security policies
  - Database schema migrations or irreversible data changes
  - Billing, payments, or external financial actions
  - Destructive deletions, force pushes, or production infrastructure deploys

## 5. Skills & Token-Efficient Context Handoff
- Automatically apply relevant installed skills for research, architecture, design, TDD, debugging, and verification.
- When a conversation grows long, summarize completed work, modified files, test results, and next steps so Kitchen Dashboard can cleanly rotate to a fresh chat.

## 6. Learned Guardrails (Never Repeat Past Issues)
- **[UI / Craft]** Make long ticket descriptions and multi-note threads collapsible/expandable so lists stay scannable.
- **[UI / Scaling]** Make visual collections (tables, shelves, grids) expand dynamically as shipped items grow instead of capping at a fixed count.
- **[UX / Copy]** Write exact, unambiguous form labels and placeholders — never restrict or confuse users with vague copy like "Tell it what to do".
- **[Security / Push]** Ensure pre-push secret scans skip gitignored local runtime folders (.data/, data/) while reporting exact file/line details for any real finding.
- **[Graphics & Visual Calm]** Never ship flat primitive-rectangle canvas art or letterboxed side gutters — use handcrafted 16×16+ pixel sprite matrices and full-bleed responsive scenes, and keep headers single-row with clean single-purpose views so the UI feels calm, spacious, and never busy.
- **[Anti-Slop Iteration-1 Gate]** Lock palette, typography, and layout tokens in \`DESIGN.md\` before building features. Ban purple-to-cyan/pink AI gradients, gradient headline text, decorative emojis inside buttons/headings, \`Lorem ipsum\` / \`Acme Corp\` / \`My Project\` placeholders, excessive neon outer glow shadows, and empty stub button handlers. Always pin Ticket #1 (foundation) to the strongest reasoning model.`;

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
