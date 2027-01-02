import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "./runtime-utils.mjs";

export const DESIGN_FILENAME = "DESIGN.md";
const MAX_DESIGN_BYTES = 24576;
const SKIP_DIRS = new Set([".git", ".agents", "node_modules", "data", ".data", "reports", "test", "scripts", "dist", "coverage"]);
const UI_EXT_RE = /\.(?:html|css|jsx|tsx)$/i;
const UI_MJS_RE = /(?:^|\/)(?:.*ui.*|.*canvas.*)\.mjs$/i;

export const DESIGN_PRESETS = Object.freeze([
  {
    id: "precision-studio",
    name: "Precision Command Tool",
    tagline: "Crisp dark slate surfaces, restrained typography, and one sharp signal accent.",
    palette: { bg: "#111318", surface: "#191c24", ink: "#eceff4", muted: "#8c95a6", accent: "#4c9aff", border: "#2a2f3d" },
    typography: "Geometric sans for UI labels, monospace with tabular numerals for metrics, logs, and IDs.",
    layoutRules: "Single-row header, 4px spacing scale, high-contrast hairline borders, max 1 primary action button per panel.",
    bannedPatterns: ["purple-to-cyan gradients", "neon outer glows", "gradient headline text", "emoji icons in buttons or headings", "placeholder copy"]
  },
  {
    id: "editorial-paper",
    name: "Warm Editorial Paper",
    tagline: "Calm cream paper grounds, ink-black serif headings, and deliberate whitespace.",
    palette: { bg: "#f7f4ee", surface: "#ffffff", ink: "#1f1d1a", muted: "#6b645a", accent: "#b85c38", border: "#e2dbd0" },
    typography: "Editorial serif for headlines, clean neutral sans for body copy, strict 65-character reading width.",
    layoutRules: "Generous vertical rhythm, flat surfaces with subtle 1px rules, zero drop-shadow clutter.",
    bannedPatterns: ["dark neon aesthetics", "glassmorphism blobs", "pulsing badges", "gradient buttons", "placeholder copy"]
  },
  {
    id: "botanical-craft",
    name: "Botanical Greenhouse",
    tagline: "Sunlit sage greens, terracotta accents, and organic warm-linen surfaces.",
    palette: { bg: "#f1f4ed", surface: "#fbfcf8", ink: "#1d2b22", muted: "#586c5e", accent: "#3f7d52", border: "#cfd9c9" },
    typography: "Warm humanist sans for copy, crisp condensed labels for plant/status chips.",
    layoutRules: "Calm open framing, earthy terracotta secondary highlights, natural contrast ratios >= 4.5:1.",
    bannedPatterns: ["cyberpunk neon", "purple-pink gradients", "excessive pill clutter", "emoji spam", "placeholder copy"]
  },
  {
    id: "swiss-minimal",
    name: "Swiss Grid Minimal",
    tagline: "Strict modular grid, crisp neutral monochrome, and one decisive vermilion accent.",
    palette: { bg: "#fafafa", surface: "#ffffff", ink: "#141414", muted: "#5c5c5c", accent: "#d93b2b", border: "#d9d9d9" },
    typography: "Neo-grotesque sans with tight display tracking and disciplined weight contrast.",
    layoutRules: "Rigid column alignment, zero rounded card spam, sharp visual hierarchy through scale and spacing.",
    bannedPatterns: ["soft glowing shadows", "rainbow badges", "gradient text", "decorative emoji headings", "placeholder copy"]
  },
  {
    id: "warm-atelier",
    name: "Warm Craft Atelier",
    tagline: "Deep espresso wood, aged brass highlights, and cozy studio illumination.",
    palette: { bg: "#1c1613", surface: "#261f1b", ink: "#f5ede4", muted: "#a69788", accent: "#d4a056", border: "#3d312a" },
    typography: "Classic display headings paired with warm legible sans-serif body text.",
    layoutRules: "Layered warm contrast, tactile button states, quiet single-purpose views with generous padding.",
    bannedPatterns: ["cold purple-blue AI gradients", "neon cyan glows", "unfilled placeholder KPI rows", "emoji chrome", "placeholder copy"]
  },
  {
    id: "pixel-diorama",
    name: "Handcrafted Pixel World",
    tagline: "Integer-scaled crisp pixel art, dark ink sprite outlines, and tactile bevelled panels.",
    palette: { bg: "#1a1724", surface: "#252133", ink: "#f2ece1", muted: "#9e97ad", accent: "#e8a84b", border: "#3e3754" },
    typography: "Pixel display font strictly for titles/badges; readable monospace for dense logs and forms.",
    layoutRules: "imageSmoothingEnabled = false, full-bleed responsive stage with zero letterbox gutters, 16x16+ outlined sprites.",
    bannedPatterns: ["blurry upscaled sprites", "flat rectangle stand-in art", "purple-cyan neon spam", "emoji buttons", "placeholder copy"]
  }
]);

const PURPLE_STOP_RE = /(?:\b(?:purple|violet|indigo|rebeccapurple|mediumpurple|blueviolet|darkviolet)\b|#[4-9a-f][0-4][0-9a-f]{4}\b|#6[0-9a-f]{5}\b|#7[0-9a-f]{5}\b|#8[0-9a-f]{5}\b|#9[0-9a-f]{5}\b|rgba?\(\s*(?:1[0-5]\d|9\d)\s*,\s*(?:[0-8]?\d)\s*,\s*(?:1[89]\d|2[0-5]\d))/i;
const CYAN_PINK_STOP_RE = /(?:\b(?:cyan|aqua|magenta|fuchsia|deeppink|hotpink|springgreen)\b|#0[0-9a-f][d-f][0-9a-f]{3}\b|#2[0-9a-f][d-f][0-9a-f]{3}\b|#ec4899\b|#f472b6\b|#06b6d4\b|#22d3ee\b|#38bdf8\b|rgba?\(\s*(?:[0-4]?\d)\s*,\s*(?:1[9]\d|2[0-5]\d)\s*,\s*(?:2[0-5]\d))/i;
const SLOP_EMOJI_RE = /[\u2728\u{1F680}\u{1F525}\u{1F4A1}\u{1F389}\u26A1]/u;
const GLOW_SHADOW_RE = /box-shadow\s*:[^;{}]*0\s+0\s+(?:2[4-9]|[3-9]\d|\d{3})px/gi;
const DEAD_HANDLER_RE = /onClick\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}|onclick\s*=\s*["']\s*return\s+false;?\s*["']/gi;
const GRADIENT_CALL_RE = /(?:linear|radial)-gradient\s*\([^)]*\)/gi;

function findLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function resolveDesignPreset(presetId = "precision-studio") {
  const clean = String(presetId || "").trim().toLowerCase();
  return DESIGN_PRESETS.find((p) => p.id === clean) || DESIGN_PRESETS[0];
}

export function resolveDesignPath(repoPath) {
  return path.join(path.resolve(repoPath || process.cwd()), DESIGN_FILENAME);
}

export function buildDesignMdContent({
  projectName = "Project",
  presetId = "precision-studio",
  projectIdea = "",
  customDirection = ""
} = {}) {
  const preset = resolveDesignPreset(presetId);
  const name = String(projectName || "Project").trim() || "Project";
  const ideaLine = String(projectIdea || "").trim();
  const customLine = String(customDirection || "").trim();
  const lines = [
    `# DESIGN.md — ${name}`,
    "",
    `Visual Direction: **${preset.name}** (\`${preset.id}\`)`,
    preset.tagline,
    ""
  ];
  if (ideaLine) {
    lines.push("## Product Purpose", ideaLine, "");
  }
  if (customLine) {
    lines.push("## Custom Direction", customLine, "");
  }
  lines.push(
    "## Locked Palette Tokens",
    `- Background: \`${preset.palette.bg}\``,
    `- Surface: \`${preset.palette.surface}\``,
    `- Primary Ink: \`${preset.palette.ink}\``,
    `- Muted Ink: \`${preset.palette.muted}\``,
    `- Accent: \`${preset.palette.accent}\``,
    `- Border: \`${preset.palette.border}\``,
    "",
    "## Typography & Layout Rhythm",
    `- Typography: ${preset.typography}`,
    `- Layout: ${preset.layoutRules}`,
    "",
    "## Iteration-1 Anti-Slop Ban List",
    ...preset.bannedPatterns.map((item) => `- Avoid ${item}.`),
    "- Never leave `Lorem ipsum`, `Acme Corp`, or `My Project` placeholder copy.",
    "- Never ship dead buttons (`onClick={() => {}}`), unstyled file inputs, or single-purpose screens cluttered with stacked KPI rows.",
    "",
    "## Mandatory Visual Walkthrough",
    "- Verify desktop (`1440x900`) and mobile (`390x844`) viewports with zero console errors, clipped labels, or horizontal overflow.",
    "- Keep primary navigation on one calm row with at most one primary call-to-action per view.",
    ""
  );
  return lines.join("\n");
}

export function readDesignSpec(repoPath) {
  const filePath = resolveDesignPath(repoPath);
  if (fs.existsSync(filePath)) {
    try {
      const content = fs.readFileSync(filePath, "utf8");
      const stat = fs.statSync(filePath);
      return {
        ok: true,
        exists: true,
        isDefault: false,
        filePath,
        fileName: DESIGN_FILENAME,
        content,
        updatedAt: stat.mtimeMs
      };
    } catch {
    }
  }
  return {
    ok: true,
    exists: false,
    isDefault: true,
    filePath,
    fileName: DESIGN_FILENAME,
    content: buildDesignMdContent({ projectName: path.basename(path.resolve(repoPath || process.cwd())) }),
    updatedAt: null
  };
}

export function ensureDesignSpecFile(repoPath, options = {}) {
  const filePath = resolveDesignPath(repoPath);
  if (fs.existsSync(filePath)) {
    return { ok: true, created: false, filePath, exists: true };
  }
  const content = buildDesignMdContent(options);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFile(filePath, content);
  return { ok: true, created: true, filePath, exists: true };
}

export function saveDesignSpec(repoPath, content) {
  const text = String(content || "").trim();
  if (!text) return { ok: false, error: "DESIGN.md content cannot be empty." };
  if (Buffer.byteLength(text, "utf8") > MAX_DESIGN_BYTES) {
    return { ok: false, error: "DESIGN.md exceeds 24 KB limit." };
  }
  const filePath = resolveDesignPath(repoPath);
  atomicWriteFile(filePath, text + "\n");
  return { ok: true, exists: true, filePath, fileName: DESIGN_FILENAME, content: text + "\n", updatedAt: Date.now() };
}

export function compactDesignSpec(raw, maxChars = 1200) {
  const lines = String(raw || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const kept = [];
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line) || /^[-*]\s/.test(line) || /^Visual Direction:/i.test(line)) {
      kept.push(line);
    }
  }
  const joined = (kept.length > 0 ? kept.join("\n") : lines.join("\n")).trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n(Read DESIGN.md for full tokens.)`;
}

export function isUiRelatedTicket(ticket = {}) {
  const text = `${ticket?.title || ""} ${ticket?.description || ""}`;
  return /\b(?:ui|ux|design|css|html|layout|canvas|theme|style|color|palette|font|typography|button|modal|page|screen|dashboard|frontend|component|visual|pixel|responsive|chart|form|nav|header|sidebar|card)\b/i.test(text);
}

export function isFoundationTicket(ticket = {}, project = null) {
  if (ticket && ticket.foundation === true) return true;
  if (project && Array.isArray(project.shipped) && project.shipped.length === 0) return true;
  if (/^TKT-0*1$/i.test(String(ticket?.id || "").trim())) return true;
  const text = `${ticket?.title || ""} ${ticket?.description || ""}`;
  return /\b(?:foundation|initial\s+scaffold|design\s+system|first\s+iteration|v1\s+mvp|bootstrap\s+app)\b/i.test(text);
}

export function scanAntiSlopText(text, rel = "ui.html") {
  const source = String(text || "");
  const findings = [];
  if (!source) return findings;

  let gradMatch;
  GRADIENT_CALL_RE.lastIndex = 0;
  while ((gradMatch = GRADIENT_CALL_RE.exec(source)) !== null) {
    const snippet = gradMatch[0];
    if (PURPLE_STOP_RE.test(snippet) && CYAN_PINK_STOP_RE.test(snippet)) {
      findings.push({
        id: `slop-gradient-${rel}-${gradMatch.index}`,
        dimension: "graphics-hierarchy",
        severity: "HIGH",
        file: rel,
        line: findLineNumber(source, gradMatch.index),
        rule: "slop-purple-cyan-gradient",
        title: "AI-slop purple/cyan/pink gradient detected",
        detail: `${rel} uses a cliché purple-to-cyan/pink gradient. Use locked DESIGN.md surface tokens instead.`,
        suggestedRule: "Replace generic purple/cyan/pink gradients with restrained surface colors from DESIGN.md."
      });
      break;
    }
  }

  const clipIdx = source.search(/background-clip\s*:\s*text/i);
  if (clipIdx >= 0 && /-webkit-text-fill-color\s*:\s*transparent/i.test(source)) {
    findings.push({
      id: `slop-gradient-text-${rel}`,
      dimension: "graphics-hierarchy",
      severity: "MEDIUM",
      file: rel,
      line: findLineNumber(source, clipIdx),
      rule: "slop-gradient-text",
      title: "AI-slop gradient headline text detected",
      detail: `${rel} clips a gradient onto transparent text. Prefer crisp high-contrast ink typography.`,
      suggestedRule: "Use solid high-contrast typography colors instead of background-clip gradient text."
    });
  }

  const placeholderRe = /\b(?:lorem\s+ipsum|acme\s+corp)\b|<(?:h1|title)[^>]*>\s*My Project\s*<\/(?:h1|title)>/i;
  const phMatch = source.match(placeholderRe);
  if (phMatch) {
    findings.push({
      id: `slop-placeholder-${rel}`,
      dimension: "ui-ux",
      severity: "HIGH",
      file: rel,
      line: findLineNumber(source, phMatch.index),
      rule: "slop-placeholder-copy",
      title: "Placeholder AI-slop copy detected",
      detail: `Found "${phMatch[0].slice(0, 48)}" in ${rel}. Replace with real domain copy.`,
      suggestedRule: "Never ship Lorem ipsum, Acme Corp, or generic 'My Project' headings."
    });
  }

  const chromeTagRe = /<(?:button|h[1-3]|a)\b[^>]*>([\s\S]{0,160}?)<\/(?:button|h[1-3]|a)>/gi;
  let tagMatch;
  while ((tagMatch = chromeTagRe.exec(source)) !== null) {
    const innerText = tagMatch[1].replace(/<[^>]+>/g, " ");
    if (SLOP_EMOJI_RE.test(innerText)) {
      findings.push({
        id: `slop-emoji-${rel}`,
        dimension: "ui-ux",
        severity: "MEDIUM",
        file: rel,
        line: findLineNumber(source, tagMatch.index),
        rule: "slop-emoji-chrome",
        title: "Decorative emoji found in UI heading/button chrome",
        detail: `${rel} uses decorative emoji inside interactive/heading markup. Use clean text or crisp SVG/pixel icons.`,
        suggestedRule: "Avoid decorative emojis inside buttons, links, and headings."
      });
      break;
    }
  }

  const glowMatches = source.match(GLOW_SHADOW_RE) || [];
  if (glowMatches.length >= 4) {
    const firstGlowIdx = source.search(GLOW_SHADOW_RE);
    findings.push({
      id: `slop-glow-${rel}`,
      dimension: "graphics-hierarchy",
      severity: "MEDIUM",
      file: rel,
      line: findLineNumber(source, Math.max(0, firstGlowIdx)),
      rule: "slop-neon-glow-spam",
      title: `Excessive neon glow shadows (${glowMatches.length}x)`,
      detail: `${rel} defines ${glowMatches.length} heavy outer glow box-shadows. Use crisp hairline borders or subtle elevation.`,
      suggestedRule: "Replace heavy outer box-shadow glows with crisp borders and tonal surface contrast."
    });
  }

  const deadMatches = source.match(DEAD_HANDLER_RE) || [];
  if (deadMatches.length >= 2) {
    const firstDeadIdx = source.search(DEAD_HANDLER_RE);
    findings.push({
      id: `slop-dead-btn-${rel}`,
      dimension: "wiring",
      severity: "HIGH",
      file: rel,
      line: findLineNumber(source, Math.max(0, firstDeadIdx)),
      rule: "slop-dead-button",
      title: `Stubbed dead button handlers (${deadMatches.length}x)`,
      detail: `${rel} contains ${deadMatches.length} empty stub click handlers. Wire real behavior or remove dead controls.`,
      suggestedRule: "Never leave empty onClick={() => {}} stub buttons in shipped UI."
    });
  }

  return findings;
}

function collectUiFiles(root) {
  const out = [];
  const walk = (dir, depth = 0) => {
    if (depth > 5 || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full === path.join(root, "desktop", "dist")) continue;
        walk(full, depth + 1);
      } else {
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (UI_EXT_RE.test(rel) || UI_MJS_RE.test(rel)) {
          out.push({ full, rel });
        }
      }
    }
  };
  walk(root, 0);
  return out.slice(0, 80);
}

export function scanRepoAntiSlop(repoPath) {
  const root = path.resolve(repoPath || process.cwd());
  const files = collectUiFiles(root);
  const findings = [];
  for (const item of files) {
    let text = "";
    try {
      const stat = fs.statSync(item.full);
      if (stat.size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(item.full, "utf8");
    } catch {
      continue;
    }
    findings.push(...scanAntiSlopText(text, item.rel));
  }
  const blockingCount = findings.filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH").length;
  return {
    ok: blockingCount === 0,
    repoPath: root,
    scannedFiles: files.length,
    blockingCount,
    totalFindings: findings.length,
    findings,
    hasDesignMd: fs.existsSync(path.join(root, DESIGN_FILENAME))
  };
}
