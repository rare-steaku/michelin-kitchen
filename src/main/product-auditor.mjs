import fs from "node:fs";
import path from "node:path";
import { clampInt } from "../shared/protocol.mjs";
import { scanAntiSlopText } from "./anti-slop.mjs";
import { inspectPyramidStatus } from "./framework-bootstrap.mjs";
import { readProductionRules } from "./production-rules.mjs";
import { walkDirectory } from "./runtime-utils.mjs";
import { scanRepoSecurity } from "./security-scanner.mjs";

const SKIP_DIRS = new Set([".git", "node_modules", ".agents", "data", ".data", "reports", "assets", "dist"]);
const UI_FILE_RE = /(?:^|[/])(?:ui|view|page|layout|canvas|hq-canvas|scene|graphics|theme|pixel-theme|renderer|sprite)[^/]*\.(?:mjs|js|ts|jsx|tsx)$/;
const SERVER_FILE_RE = /(?:^|[/])(?:server|api|routes)[^/]*\.(?:mjs|js|ts)$/;

function findLineNumber(content, index) {
  if (index < 0) return 1;
  return content.slice(0, index).split("\n").length;
}

function normalizeRoutePattern(raw) {
  const cleaned = String(raw || "").split("?")[0].trim();
  if (!cleaned.startsWith("/api/")) return "";
  return cleaned
    .replace(/\$\{[^}]+\}/g, ":param")
    .replace(/[/][A-Za-z0-9_-]*\d+[A-Za-z0-9_-]*(?=[/]|$)/g, "/:param")
    .replace(/[/]:[^/]+/g, "/:param")
    .replace(/[/]+$/, "");
}

function extractFrontendApiCalls(text) {
  const out = [];
  const re = /fetch\s*\(\s*(?:`([^`]+)`|"([^"]+)"|'([^']+)')/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1] || m[2] || m[3] || "";
    const apiIdx = raw.indexOf("/api/");
    if (apiIdx === -1) continue;
    const route = raw.slice(apiIdx).split("?")[0];
    if (route.includes("${") && route.endsWith("${")) continue;
    out.push({ raw: route, norm: normalizeRoutePattern(route), index: m.index });
  }
  return out;
}

function extractBackendApiRoutes(text) {
  const exact = new Set();
  const patterns = [];
  const litRe = /["'`](\/api\/[A-Za-z0-9_/:.-]+)["'`]/g;
  let m;
  while ((m = litRe.exec(text)) !== null) {
    const norm = normalizeRoutePattern(m[1]);
    if (norm) exact.add(norm);
  }
  const regexRe = /\/(\^?\\\/api\\\/[^/\n]+)\//g;
  while ((m = regexRe.exec(text)) !== null) {
    try {
      const cleaned = m[1].replace(/\\\//g, "/");
      patterns.push(new RegExp(cleaned));
    } catch (_err) { }
  }
  return { exact, patterns };
}

function routeMatchesBackend(call, backend) {
  if (!call.norm) return true;
  if (backend.exact.has(call.norm)) return true;
  const sample = call.norm.replace(/:param/g, "sample123");
  for (const re of backend.patterns) {
    if (re.test(sample) || re.test(call.raw)) return true;
  }
  for (const ex of backend.exact) {
    if (ex.endsWith("/") && sample.startsWith(ex)) return true;
    if (call.raw.startsWith(ex) && (call.raw.length === ex.length || call.raw[ex.length] === "/")) return true;
  }
  return false;
}

function collectDuplicateButtonLabels(htmlText) {
  const formRe = /<form\b[^>]*>([\s\S]*?)<\/form>/gi;
  const dupes = [];
  let fm;
  while ((fm = formRe.exec(htmlText)) !== null) {
    const block = fm[1];
    const counts = new Map();
    const btnRe = /<button\b[^>]*>([\s\S]*?)<\/button>/gi;
    let bm;
    while ((bm = btnRe.exec(block)) !== null) {
      const label = bm[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (!label || label.length <= 2) continue;
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    for (const [label, count] of counts.entries()) {
      if (count > 1) {
        dupes.push({ label, count, line: findLineNumber(htmlText, fm.index) });
      }
    }
  }
  return dupes;
}

function scoreFromFindings(findings, dimension) {
  let score = 100;
  for (const f of findings) {
    if (f.dimension !== dimension) continue;
    if (f.severity === "CRITICAL") score -= 35;
    else if (f.severity === "HIGH") score -= 22;
    else if (f.severity === "MEDIUM") score -= 12;
    else score -= 5;
  }
  return clampInt(score, 0, 100, 0);
}

function gradeFromScore(score) {
  if (score >= 92) return "A";
  if (score >= 82) return "B";
  if (score >= 70) return "C";
  if (score >= 55) return "D";
  return "F";
}

export class ProductAuditor {
  #latestAudits = new Map();

  #collectBackendRoutes(serverFiles) {
    const backendRoutes = { exact: new Set(), patterns: [] };
    for (const sf of serverFiles) {
      try {
        const content = fs.readFileSync(sf, "utf8");
        const ext = extractBackendApiRoutes(content);
        for (const r of ext.exact) backendRoutes.exact.add(r);
        for (const p of ext.patterns) backendRoutes.patterns.push(p);
      } catch (_err) { }
    }
    return backendRoutes;
  }

  #auditUiFile(rel, text, backendRoutes, findings) {
    const vagueMatch = text.match(/Tell it what to do/i);
    if (vagueMatch) {
      findings.push({
        id: `vague-copy-${rel}`,
        dimension: "ui-ux",
        severity: "MEDIUM",
        file: rel,
        line: findLineNumber(text, vagueMatch.index),
        title: "Vague or overly narrow input label wording",
        detail: `Found "${vagueMatch[0]}" in ${rel}. Use exact, descriptive field labels telling the user everything they can enter.`,
        suggestedRule: "Write exact, clear form labels and placeholders that explain every kind of input accepted — avoid vague labels like 'Tell it what to do'."
      });
    }

    const rawFileInput = text.match(/<input\b[^>]*type=["']file["'][^>]*>/i);
    if (rawFileInput && !/::file-selector-button|file-upload-btn|sr-only|display:\s*none|visually-hidden/i.test(text)) {
      findings.push({
        id: `unstyled-file-${rel}`,
        dimension: "ui-ux",
        severity: "LOW",
        file: rel,
        line: findLineNumber(text, rawFileInput.index),
        title: "Unstyled native file upload input",
        detail: `${rel} renders a raw native <input type="file"> without custom theme styling (e.g., ::file-selector-button).`,
        suggestedRule: "Always style <input type=\"file\"> inputs to match the app theme using ::file-selector-button or a themed trigger button."
      });
    }

    if (/<table\b/i.test(text) && !/overflow-x\s*:\s*auto/i.test(text)) {
      const tIdx = text.search(/<table\b/i);
      findings.push({
        id: `table-overflow-${rel}`,
        dimension: "ui-ux",
        severity: "MEDIUM",
        file: rel,
        line: findLineNumber(text, tIdx),
        title: "Data table missing horizontal scroll container",
        detail: `${rel} contains a <table> without an overflow-x: auto responsive wrapper, which can clip columns on narrow viewports.`,
        suggestedRule: "Wrap every data <table> in an overflow-x: auto container so columns never clip past card borders on narrow or mobile viewports."
      });
    }

    const cdnMatch = text.match(/<(?:script|link|img)[^>]+(?:src|href)=["']https?:[/][/][^"']+["']/i);
    if (cdnMatch && !rel.startsWith("mobile-app/")) {
      findings.push({
        id: `external-cdn-${rel}`,
        dimension: "wiring",
        severity: "HIGH",
        file: rel,
        line: findLineNumber(text, cdnMatch.index),
        title: "External CDN asset URL found in local app UI",
        detail: `${rel} references an external http(s) asset URL, violating offline-first local privacy guarantees.`,
        suggestedRule: "Never load external CDN scripts, stylesheets, or images in local app UIs — bundle assets locally."
      });
    }

    for (const d of collectDuplicateButtonLabels(text).slice(0, 3)) {
      findings.push({
        id: `dup-btn-${rel}-${d.label}`,
        dimension: "ui-ux",
        severity: "MEDIUM",
        file: rel,
        line: d.line,
        title: `Duplicate button label "${d.label}" (${d.count}x) in same form`,
        detail: `Form in ${rel} has ${d.count} buttons with identical label "${d.label}", creating UI & accessibility ambiguity.`,
        suggestedRule: "Give every button within the same form or panel a distinct, unambiguous label."
      });
    }

    this.#auditCanvasAndHeader(rel, text, findings);
    findings.push(...scanAntiSlopText(text, rel));

    if (backendRoutes.exact.size > 0 || backendRoutes.patterns.length > 0) {
      const apiCalls = extractFrontendApiCalls(text);
      const missingRoutes = new Set();
      for (const call of apiCalls) {
        if (call.raw.includes("127.0.0.1") || call.raw.includes("localhost")) continue;
        if (call.norm.length < 6) continue;
        if (!routeMatchesBackend(call, backendRoutes) && !missingRoutes.has(call.norm)) {
          missingRoutes.add(call.norm);
          findings.push({
            id: `missing-route-${call.norm}`,
            dimension: "wiring",
            severity: "HIGH",
            file: rel,
            line: findLineNumber(text, call.index),
            title: `Frontend fetches unmatched backend route ${call.norm}`,
            detail: `${rel} calls fetch("${call.raw}") which did not match a declared backend handler.`,
            suggestedRule: "Verify every frontend fetch('/api/...') route matches an implemented backend handler and is covered by an HTTP test."
          });
        }
      }
    }
  }

  #auditCanvasAndHeader(rel, text, findings) {
    const canvasContainMatch = text.match(/object-fit\s*:\s*contain/i);
    const hasResponsiveCanvasSizing = /drawExtendedRoomFrame|ResizeObserver|resizeCanvas|syncCanvasSize|\b(?:displayCanvas|canvas|sceneCanvas)\.width\s*=/i.test(text);
    if (canvasContainMatch && /<canvas\b|canvas#/i.test(text) && /max-height\s*:/i.test(text) && !hasResponsiveCanvasSizing) {
      findings.push({
        id: `canvas-letterbox-gutters-${rel}`,
        dimension: "graphics-hierarchy",
        severity: "HIGH",
        file: rel,
        line: findLineNumber(text, canvasContainMatch.index),
        title: "Canvas uses object-fit: contain with max-height (empty side gutters)",
        detail: `${rel} letterboxes a fixed-aspect <canvas> inside a wider stage, creating wide empty dark sidebars. Match the canvas aspect ratio or extend the room viewport responsively so graphics fill 100% of the stage.`,
        suggestedRule: "Never letterbox a hero <canvas> with object-fit: contain + max-height — size the virtual scene and canvas to fill the entire container cleanly with zero empty side gutters."
      });
    }

    const fillRectCount = (text.match(/\.fillRect\s*\(/g) || []).length;
    if (fillRectCount >= 12 && /getContext\s*\(\s*["']2d["']\s*\)/.test(text)) {
      const hasRichSpriteCraft = /\b(?:makeSprite|drawSprite|drawPixelSprite|buildCharFrames|createImageData|putImageData|spriteAtlas|SPRITE_GRID|drawCharacterSprite|Path2D)\b|new\s+Image\s*\(/i.test(text);
      if (!hasRichSpriteCraft) {
        const ctxIdx = text.search(/getContext\s*\(\s*["']2d["']\s*\)/);
        findings.push({
          id: `low-craft-canvas-graphics-${rel}`,
          dimension: "graphics-hierarchy",
          severity: "HIGH",
          file: rel,
          line: findLineNumber(text, ctxIdx),
          title: "Low-craft primitive-rectangle canvas graphics detected",
          detail: `${rel} draws ${fillRectCount} raw fillRect calls without handcrafted multi-color sprite matrices, animated character frames, or layered assets, producing flat boxy visuals.`,
          suggestedRule: "Build custom <canvas> scenes with handcrafted multi-color 16x16+ pixel sprite matrices (dark outlines, shading, highlights, multi-frame walk cycles, architectural depth & props) instead of raw fillRect boxes."
        });
      }
      if (/pixel|VIRTUAL_W|HQ_VIRTUAL/i.test(text) && !/imageSmoothingEnabled\s*=\s*false/i.test(text)) {
        const ctxIdx = text.search(/getContext\s*\(\s*["']2d["']\s*\)/);
        findings.push({
          id: `canvas-missing-pixel-crisp-${rel}`,
          dimension: "graphics-hierarchy",
          severity: "MEDIUM",
          file: rel,
          line: findLineNumber(text, ctxIdx),
          title: "Pixel-art canvas missing imageSmoothingEnabled = false",
          detail: `${rel} renders pixel graphics onto a 2D canvas without disabling smoothing, causing blurry upscaled sprites.`,
          suggestedRule: "Always set ctx.imageSmoothingEnabled = false and CSS image-rendering: pixelated on pixel-art canvases."
        });
      }
      const squashedStage = text.match(/\.hq-stage\s*\{[^}]*\bheight\s*:\s*(\d+)px/i);
      if (squashedStage && Number(squashedStage[1]) > 0 && Number(squashedStage[1]) < 340) {
        findings.push({
          id: `canvas-squashed-stage-${rel}`,
          dimension: "graphics-hierarchy",
          severity: "MEDIUM",
          file: rel,
          line: findLineNumber(text, squashedStage.index),
          title: `Hero pixel-art stage height (${squashedStage[1]}px) is too squashed for chunky sprites`,
          detail: `${rel} renders the desktop pixel-art showcase at only ${squashedStage[1]}px tall, shrinking 16x16–24x24 sprites into tiny stamps. Use >= 380px desktop showcase height so pixel craft reads bold and chunky.`,
          suggestedRule: "Give desktop pixel-art hero canvases generous vertical height (>= 380px) so pixel sprites render at a chunky, readable 2.5x+ scale instead of tiny stamps."
        });
      }
    }

    const headerMatch = text.match(/<header\b[^>]*>([\s\S]*?)<\/header>/i);
    if (headerMatch) {
      const headerHtml = headerMatch[1]
        .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, "")
        .replace(/<div\b[^>]*role=["']menu["'][^>]*>[\s\S]*?<\/div>/gi, "");
      const headerControlCount =
        (headerHtml.match(/<button\b/gi) || []).length +
        (headerHtml.match(/<select\b/gi) || []).length +
        (headerHtml.match(/class=["'][^"']*\b(?:quota-wrap|status-pill|metric-pill)\b/gi) || []).length;
      if (headerControlCount >= 7) {
        findings.push({
          id: `busy-header-overload-${rel}`,
          dimension: "graphics-hierarchy",
          severity: "HIGH",
          file: rel,
          line: findLineNumber(text, headerMatch.index),
          title: `Overcrowded header with ${headerControlCount} competing controls/pills (UI too busy)`,
          detail: `<header> in ${rel} stacks ${headerControlCount} non-navigation buttons, selects, and status widgets at once. Keep headers to 1 clean row with brand, primary nav, 1 compact status dot, and at most 1 primary CTA.`,
          suggestedRule: "Keep the app header to 1 calm row: brand, concise view navigation, 1 compact status indicator, and at most 1 primary action button — move secondary actions and diagnostics into focused views or modals."
        });
      }
      if (/health-meta-line|Data:\s*[^<]*·[^<]*·/i.test(headerMatch[1]) && /text-overflow\s*:\s*ellipsis/i.test(text)) {
        findings.push({
          id: `clipped-header-telemetry-${rel}`,
          dimension: "graphics-hierarchy",
          severity: "MEDIUM",
          file: rel,
          line: findLineNumber(text, headerMatch.index),
          title: "Clipped multi-field telemetry wall inside header badge",
          detail: `<header> in ${rel} crams multi-segment file paths and status text into an ellipsis-truncated pill. Show a concise 1-word status dot in the header and reveal full diagnostics inside a click-to-open modal.`,
          suggestedRule: "Never cram multi-segment file paths or telemetry lists into a clipped header badge — show a concise status indicator and put full details in an inspector modal."
        });
      }
    }
  }

  #auditCombinedUi(uiRecords, uiFiles, relOf, hasAnyCss, hasMediaQuery, findings) {
    const combinedUiText = uiRecords.map((r) => r.text).join("\n");
    const primaryUiFile = uiRecords[0] ? uiRecords[0].rel : "index.html";
    if (
      /<select\b[^>]*id=["'][^"']*(?:palette|theme|world)[^"']*["']/i.test(combinedUiText) &&
      /data-(?:hq-)?world=|hq-world-switcher/i.test(combinedUiText)
    ) {
      findings.push({
        id: "duplicate-theme-switcher",
        dimension: "graphics-hierarchy",
        severity: "MEDIUM",
        file: primaryUiFile,
        line: 1,
        title: "Duplicate theme / world switchers shown simultaneously",
        detail: "UI renders both a header theme/palette dropdown and a separate inline world button strip. Keep one clean theme switcher to reduce visual noise.",
        suggestedRule: "Expose only one theme/world switcher in the entire app instead of duplicating dropdowns and inline theme buttons."
      });
    }

    const mainMatch = combinedUiText.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (mainMatch) {
      const mainBody = mainMatch[1];
      const tabBtnCount = (mainBody.match(/class=["'][^"']*\btab-btn\b/gi) || []).length;
      const isHeroIsolatedInTab = /<section[^>]*id=["']tab-[^"']*["'][^>]*class=["'][^"']*\bpanel\b[^>]*>\s*(?:\$\{renderHqFloorHtml|<section[^>]*class=["'][^"']*\bhq-shell\b)/i.test(mainBody);
      const hasPersistentHero = !isHeroIsolatedInTab && /renderHqFloorHtml|<section[^>]*class=["'][^"']*\bhq-shell\b/i.test(mainBody);
      const hasPersistentKpis = !isHeroIsolatedInTab && /<section[^>]*class=["'][^"']*\bkpi-grid\b[^>]*id=["']kpi-grid["']/i.test(mainBody);
      const hasStationStrip = /hq-station-strip/i.test(combinedUiText);
      if (hasPersistentHero && hasPersistentKpis && (tabBtnCount >= 6 || hasStationStrip)) {
        findings.push({
          id: "busy-above-fold-stack",
          dimension: "graphics-hierarchy",
          severity: "HIGH",
          file: primaryUiFile,
          line: 1,
          title: "Crowded above-the-fold layout stacks hero canvas, station strip, KPIs, and tabs together",
          detail: `Main shell permanently stacks an always-visible hero canvas, station cards, KPI grid, and ${tabBtnCount} tabs above every workspace panel, creating a busy cluttered screen. Separate the hero visual floor and focused workspaces into clean single-purpose views.`,
          suggestedRule: "Use clean single-purpose views (e.g., dedicated HQ Floor view vs focused workspace tabs) instead of permanently stacking hero canvas + station strips + KPI cards + 6+ tabs simultaneously above the fold."
        });
      }
    }

    if (hasAnyCss && !hasMediaQuery) {
      findings.push({
        id: "missing-responsive-media",
        dimension: "ui-ux",
        severity: "MEDIUM",
        file: uiFiles[0] ? relOf(uiFiles[0]) : "index.html",
        line: 1,
        title: "No responsive @media breakpoints detected in UI",
        detail: "UI styles lack @media breakpoints for 1280px laptops and 390px mobile screens.",
        suggestedRule: "Include responsive @media breakpoints and verify zero horizontal overflow at 1440px, 1280px, 1024px, and 390px mobile."
      });
    }
  }

  #auditVerificationAndWorkflow(root, options, findings) {
    const pyramid = inspectPyramidStatus(root, options.humanReviewPolicy || "flagged");
    const testDir = path.join(root, "test");
    const testFiles = fs.existsSync(testDir)
      ? fs.readdirSync(testDir).filter((f) => /\.(?:test|spec)\.(?:mjs|js|ts)$/.test(f))
      : [];
    if (testFiles.length === 0) {
      findings.push({
        id: "no-test-files",
        dimension: "verification",
        severity: "HIGH",
        file: "test/",
        line: 0,
        title: "No automated test files found in test/",
        detail: "Add runnable automated tests in test/ so agents can prove every change works deterministically.",
        suggestedRule: "Always create runnable test files in test/ covering validation, boundary clamping, and end-to-end flows."
      });
    }
    for (const layer of (pyramid.layers || [])) {
      if (!layer.ok && layer.id !== "human") {
        findings.push({
          id: `pyramid-${layer.id}`,
          dimension: layer.id === "prose" ? "workflow" : "verification",
          severity: layer.id === "static" || layer.id === "verification" ? "MEDIUM" : "LOW",
          file: layer.id === "prose" ? "AGENTS.md" : "package.json",
          line: 0,
          title: `Verification Pyramid gap: ${layer.name}`,
          detail: layer.detail,
          suggestedRule: `Maintain ${layer.name} (${layer.detail}) so deterministic checks catch regressions automatically.`
        });
      }
    }

    const rulesDoc = readProductionRules(root);
    const learnedCount = (String(rulesDoc.content || "").match(/^- \*\*\[[^\]]+\]\*\*/gm) || []).length;
    if (!rulesDoc.exists) {
      findings.push({
        id: "missing-production-rules",
        dimension: "workflow",
        severity: "MEDIUM",
        file: "PRODUCTION_RULES.md",
        line: 0,
        title: "PRODUCTION_RULES.md not yet saved in project repo",
        detail: "Using fallback defaults only. Save PRODUCTION_RULES.md in Tools -> Rules so workflow & learned guardrails live with the repo.",
        suggestedRule: "Keep PRODUCTION_RULES.md committed in every project repo so every agent run follows the full 6-stage harness."
      });
    }

    return { testFiles, rulesDoc, learnedCount };
  }

  async #auditSecurity(root, findings) {
    const gitignorePath = path.join(root, ".gitignore");
    const gitignoreText = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, "utf8") : "";
    if (!fs.existsSync(gitignorePath)) {
      findings.push({
        id: "missing-gitignore",
        dimension: "security",
        severity: "MEDIUM",
        file: ".gitignore",
        line: 0,
        title: "Missing .gitignore file",
        detail: "Create .gitignore covering node_modules/, .env, data/, and .data/ so local secrets and runtime files are never pushed.",
        suggestedRule: "Always maintain .gitignore covering node_modules/, .env, .data/, data/, and build artifacts."
      });
    } else if (fs.existsSync(path.join(root, ".data")) && !/\.data/.test(gitignoreText)) {
      findings.push({
        id: "unignored-dotdata",
        dimension: "security",
        severity: "HIGH",
        file: ".gitignore",
        line: 1,
        title: ".data/ runtime directory is not gitignored",
        detail: "Local runtime storage .data/ exists without an ignore rule in .gitignore, risking leaking personal data on git push.",
        suggestedRule: "Ensure local runtime storage folders (.data/, data/) are listed in .gitignore before pushing."
      });
    }

    const security = await scanRepoSecurity(root);
    if (!security.ok) {
      for (const sf of (security.findings || []).filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH")) {
        findings.push({
          id: `sec-${sf.file}-${sf.line}-${sf.rule}`,
          dimension: "security",
          severity: sf.severity,
          file: sf.file,
          line: sf.line || 0,
          title: `Pre-push security block: ${sf.label}`,
          detail: `${sf.file}${sf.line ? `:${sf.line}` : ""} (${sf.rule}) — ${sf.preview}`,
          suggestedRule: "Run pre-push security scan before shipping; never commit secrets or leave unignored credential/runtime files in git."
        });
      }
    }
    return security;
  }

  async run(repoPath, options = {}) {
    const root = path.resolve(repoPath || process.cwd());
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return { ok: false, error: `Repository directory not found: ${root}` };
    }

    const findings = [];
    const allFiles = walkDirectory(root, SKIP_DIRS);
    const relOf = (full) => path.relative(root, full).split(path.sep).join("/");

    const uiFiles = allFiles.filter((f) => {
      const rel = relOf(f);
      if (rel.startsWith("test/") || rel.startsWith("scripts/")) return false;
      return rel === "index.html" || /\.html$/.test(rel) || UI_FILE_RE.test(rel);
    });
    const serverFiles = allFiles.filter((f) => SERVER_FILE_RE.test(relOf(f)));
    const backendRoutes = this.#collectBackendRoutes(serverFiles);

    let hasAnyCss = false;
    let hasMediaQuery = false;
    const uiRecords = [];

    for (const uf of uiFiles) {
      const rel = relOf(uf);
      let text = "";
      try { text = fs.readFileSync(uf, "utf8"); } catch (_err) { continue; }
      if (text.length > 1200000) continue;
      uiRecords.push({ rel, text });
      if (/<style\b|font-family\s*:|display\s*:\s*(?:flex|grid)/i.test(text)) hasAnyCss = true;
      if (/@media\s*\(/i.test(text)) hasMediaQuery = true;
      this.#auditUiFile(rel, text, backendRoutes, findings);
    }

    this.#auditCombinedUi(uiRecords, uiFiles, relOf, hasAnyCss, hasMediaQuery, findings);
    const { testFiles, rulesDoc, learnedCount } = this.#auditVerificationAndWorkflow(root, options, findings);
    const security = await this.#auditSecurity(root, findings);

    const dimensions = [
      { id: "graphics-hierarchy", label: "Graphics & Visual Calm", score: scoreFromFindings(findings, "graphics-hierarchy") },
      { id: "ui-ux", label: "UI, Copy & Craft", score: scoreFromFindings(findings, "ui-ux") },
      { id: "wiring", label: "API & Route Wiring", score: scoreFromFindings(findings, "wiring") },
      { id: "verification", label: "Verification Pyramid", score: scoreFromFindings(findings, "verification") },
      { id: "security", label: "Push & Local Security", score: scoreFromFindings(findings, "security") },
      { id: "workflow", label: "Workflow Rules & Skills", score: scoreFromFindings(findings, "workflow") }
    ];
    const score = Math.round(dimensions.reduce((sum, d) => sum + d.score, 0) / dimensions.length);
    const grade = gradeFromScore(score);
    const highCount = findings.filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH").length;
    const report = {
      ok: true,
      repoPath: root,
      score,
      grade,
      highCount,
      totalFindings: findings.length,
      testFilesCount: testFiles.length,
      learnedRulesCount: learnedCount,
      rulesExists: rulesDoc.exists,
      securityOk: security.ok,
      scannedFiles: security.scannedFiles,
      gitleaksUsed: security.gitleaksUsed,
      dimensions,
      findings,
      summary: findings.length === 0
        ? `Production Self-Audit passed (${score}/100, Grade ${grade}) — 0 issues across UI/UX, API wiring, tests, security, and workflow rules.`
        : `Self-Audit scored ${score}/100 (Grade ${grade}): ${findings.length} finding(s) (${highCount} critical/high) ready to auto-fix or add to PRODUCTION_RULES.md.`,
      auditedAt: Date.now()
    };

    this.#latestAudits.set(root, report);
    return report;
  }

  getLatest(repoPath) {
    const root = path.resolve(repoPath || process.cwd());
    return this.#latestAudits.get(root) || null;
  }

  formatSummaryForPrompt(auditReport) {
    if (!auditReport || !auditReport.ok) return "";
    const priorityWeight = (f) => {
      const sev = f.severity === "CRITICAL" ? 0 : (f.severity === "HIGH" ? 1 : 2);
      const dim = f.dimension === "graphics-hierarchy" || f.dimension === "ui-ux" ? 0 : 1;
      return sev * 10 + dim;
    };
    const active = (auditReport.findings || [])
      .filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH" || f.severity === "MEDIUM")
      .sort((a, b) => priorityWeight(a) - priorityWeight(b))
      .slice(0, 8);
    if (active.length === 0) return "";
    const lines = [
      `Latest Self-Audit Score: ${auditReport.score}/100 (Grade ${auditReport.grade}) — fix or avoid introducing any of these open findings:`
    ];
    for (const f of active) {
      lines.push(`- [${f.severity} · ${f.dimension}] ${f.title} (${f.file}${f.line ? `:${f.line}` : ""}): ${f.detail}`);
    }
    return lines.join("\n").slice(0, 1800);
  }
}

const defaultProductAuditor = new ProductAuditor();

export function runProductSelfAudit(repoPath, options = {}) {
  return defaultProductAuditor.run(repoPath, options);
}

export function getLatestAudit(repoPath) {
  return defaultProductAuditor.getLatest(repoPath);
}

export function formatAuditSummaryForPrompt(auditReport) {
  return defaultProductAuditor.formatSummaryForPrompt(auditReport);
}
