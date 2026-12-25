import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.KITCHEN_DATA_DIR ? path.resolve(process.env.KITCHEN_DATA_DIR) : path.join(process.cwd(), "data");
const GAME_FILE = path.join(DATA_DIR, "gamification.json");

const RANKS = [
  { level: 1, title: "Dishwasher", minXp: 0 },
  { level: 2, title: "Prep Cook", minXp: 80 },
  { level: 3, title: "Line Cook", minXp: 180 },
  { level: 4, title: "Station Chef", minXp: 320 },
  { level: 5, title: "Sous Chef", minXp: 500 },
  { level: 6, title: "Chef de Cuisine", minXp: 740 },
  { level: 7, title: "1-Star Chef", minXp: 1040 },
  { level: 8, title: "2-Star Chef", minXp: 1400 },
  { level: 9, title: "3-Star Michelin Chef", minXp: 1850 },
  { level: 10, title: "Culinary Legend", minXp: 2400 }
];

const XP_ACTIONS = {
  create_project: { xp: 40, label: "New kitchen launched", questKey: "projects" },
  prep_prompt: { xp: 10, label: "Skill-prepped instruction", questKey: "preps" },
  add_strict_test: { xp: 25, label: "Created strict test file", questKey: "tests" },
  run_tests_pass: { xp: 15, label: "Project tests passed", questKey: "testRuns" },
  ship_ticket: { xp: 50, label: "Shipped verified ticket", questKey: "ships" },
  strict_ship_bonus: { xp: 20, label: "Strict tests all green bonus", questKey: "ships" },
  security_clean: { xp: 20, label: "Zero-leak security scan", questKey: "scans" },
  git_push: { xp: 35, label: "Pushed verified code", questKey: "pushes" },
  overnight_ready: { xp: 30, label: "Overnight harness ready", questKey: "overnight" },
  mobile_paired: { xp: 25, label: "Mobile Companion enabled", questKey: "mobile" }
};

const BADGE_DEFS = [
  { id: "first-ship", name: "First Service", desc: "Approve and ship your first ticket.", check: (s) => (s.stats.ships || 0) >= 1 },
  { id: "strict-guard", name: "Strict Guard", desc: "Create a strict runnable test file.", check: (s) => (s.stats.tests || 0) >= 1 },
  { id: "clean-hands", name: "Clean Hands", desc: "Pass a zero-leak pre-push security scan.", check: (s) => (s.stats.scans || 0) >= 1 },
  { id: "skill-master", name: "Skill Whisperer", desc: "Use skill-backed Prep for AI 3 times.", check: (s) => (s.stats.preps || 0) >= 3 },
  { id: "night-owl", name: "Night Owl", desc: "Generate an Overnight Remote Agent harness.", check: (s) => (s.stats.overnight || 0) >= 1 },
  { id: "mobile-commander", name: "Pocket Expo", desc: "Pair Mobile Companion on your local Wi-Fi.", check: (s) => (s.stats.mobile || 0) >= 1 },
  { id: "ship-captain", name: "Ship Captain", desc: "Push verified commits to a remote repo.", check: (s) => (s.stats.pushes || 0) >= 1 },
  { id: "combo-chef", name: "Michelin Rhythm", desc: "Ship 5 verified tickets total.", check: (s) => (s.stats.ships || 0) >= 5 }
];

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function yesterdayKey() {
  const d = new Date(Date.now() - 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function defaultState() {
  return {
    xp: 0,
    stars: 0,
    streakDays: 0,
    lastActiveDay: "",
    stats: { projects: 0, preps: 0, tests: 0, testRuns: 0, ships: 0, scans: 0, pushes: 0, overnight: 0, mobile: 0 },
    dailyDay: todayKey(),
    daily: { preps: 0, testRuns: 0, ships: 0, scans: 0 },
    unlockedBadges: [],
    feed: []
  };
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${GAME_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, GAME_FILE);
}

export function loadGamification() {
  if (!fs.existsSync(GAME_FILE)) {
    const fresh = defaultState();
    saveState(fresh);
    return fresh;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(GAME_FILE, "utf8"));
    const merged = { ...defaultState(), ...parsed, stats: { ...defaultState().stats, ...(parsed.stats || {}) } };
    if (merged.dailyDay !== todayKey()) {
      merged.dailyDay = todayKey();
      merged.daily = { preps: 0, testRuns: 0, ships: 0, scans: 0 };
      saveState(merged);
    }
    return merged;
  } catch (_err) {
    try { fs.renameSync(GAME_FILE, `${GAME_FILE}.corrupt.${Date.now()}`); } catch (_e) { }
    const fresh = defaultState();
    saveState(fresh);
    return fresh;
  }
}

function computeRank(xp) {
  let current = RANKS[0];
  let next = RANKS[1] || null;
  for (let i = 0; i < RANKS.length; i++) {
    if (xp >= RANKS[i].minXp) {
      current = RANKS[i];
      next = RANKS[i + 1] || null;
    }
  }
  const span = next ? Math.max(1, next.minXp - current.minXp) : 1;
  const pct = next ? Math.min(100, Math.round(((xp - current.minXp) / span) * 100)) : 100;
  return {
    level: current.level,
    title: current.title,
    currentMinXp: current.minXp,
    nextLevelXp: next ? next.minXp : current.minXp,
    nextTitle: next ? next.title : "MAX RANK",
    progressPct: pct
  };
}

function buildDailyQuests(state) {
  const d = state.daily || {};
  return [
    { id: "q-prep", title: "Skill-prep 1 instruction", progress: Math.min(1, d.preps || 0), target: 1, rewardXp: 15, done: (d.preps || 0) >= 1 },
    { id: "q-test", title: "Run passing project tests", progress: Math.min(1, d.testRuns || 0), target: 1, rewardXp: 20, done: (d.testRuns || 0) >= 1 },
    { id: "q-ship", title: "Approve & ship 1 ticket", progress: Math.min(1, d.ships || 0), target: 1, rewardXp: 35, done: (d.ships || 0) >= 1 },
    { id: "q-scan", title: "Run a clean security scan", progress: Math.min(1, d.scans || 0), target: 1, rewardXp: 20, done: (d.scans || 0) >= 1 }
  ];
}

export function getGamificationSnapshot() {
  const state = loadGamification();
  const rank = computeRank(state.xp);
  const badges = BADGE_DEFS.map((b) => ({
    id: b.id,
    name: b.name,
    desc: b.desc,
    unlocked: state.unlockedBadges.includes(b.id)
  }));
  return {
    ok: true,
    xp: state.xp,
    stars: state.stars,
    streakDays: state.streakDays,
    rank,
    stats: state.stats,
    dailyQuests: buildDailyQuests(state),
    badges,
    feed: (state.feed || []).slice(0, 20)
  };
}

export function awardXp(actionId, detail = "") {
  const def = XP_ACTIONS[actionId];
  if (!def) return { ok: false, awarded: 0, snapshot: getGamificationSnapshot() };
  const state = loadGamification();
  const beforeRank = computeRank(state.xp);
  const today = todayKey();
  if (state.lastActiveDay !== today) {
    state.streakDays = state.lastActiveDay === yesterdayKey() ? (state.streakDays + 1) : 1;
    state.lastActiveDay = today;
  }
  state.xp += def.xp;
  if (actionId === "ship_ticket") state.stars += 1;
  if (def.questKey && def.questKey in state.stats) state.stats[def.questKey] += 1;
  if (def.questKey && def.questKey in state.daily) state.daily[def.questKey] += 1;

  const newlyUnlocked = [];
  for (const b of BADGE_DEFS) {
    if (!state.unlockedBadges.includes(b.id) && b.check(state)) {
      state.unlockedBadges.push(b.id);
      state.xp += 30;
      newlyUnlocked.push({ id: b.id, name: b.name });
    }
  }
  const afterRank = computeRank(state.xp);
  const leveledUp = afterRank.level > beforeRank.level;

  state.feed.unshift({
    ts: Date.now(),
    actionId,
    label: def.label,
    detail: String(detail || "").slice(0, 120),
    xp: def.xp + newlyUnlocked.length * 30,
    leveledUp,
    newBadges: newlyUnlocked.map((b) => b.name)
  });
  state.feed = state.feed.slice(0, 30);
  saveState(state);

  return {
    ok: true,
    awarded: def.xp,
    leveledUp,
    newlyUnlocked,
    snapshot: getGamificationSnapshot()
  };
}
