import { validateAutopilotPolicy } from "./autonomous-ship.mjs";

const PUSH_WINDOW_MS = 60 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 40;
const CIRCUIT_BREAK_FAILURE_THRESHOLD = 3;

function toNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function toNullableTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function countQueuedTickets(project) {
  if (Array.isArray(project?.tickets)) {
    return project.tickets.filter((t) => t?.status === "QUEUED" || t?.status === "CHANGES_REQUESTED").length;
  }
  const count = Number(project?.queuedCount);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function isWithinQuietHours(hour, start, end) {
  const h = Number(hour);
  const s = Number(start);
  const e = Number(end);
  if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e < 0 || s > 23 || e > 23 || s === e) {
    return false;
  }
  const hh = ((Math.floor(h) % 24) + 24) % 24;
  if (s < e) {
    return hh >= s && hh < e;
  }
  return hh >= s || hh < e;
}

export class AutopilotDaemon {
  constructor({
    loadProject,
    queueIssues,
    queueAuditFixes,
    executeNextTicket,
    getDailySpendUsd,
    onEvent,
    onPersist
  } = {}) {
    this.loadProject = typeof loadProject === "function" ? loadProject : null;
    this.queueIssues = typeof queueIssues === "function" ? queueIssues : null;
    this.queueAuditFixes = typeof queueAuditFixes === "function" ? queueAuditFixes : null;
    this.executeNextTicket = typeof executeNextTicket === "function" ? executeNextTicket : null;
    this.getDailySpendUsd = typeof getDailySpendUsd === "function" ? getDailySpendUsd : null;
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.onPersist = typeof onPersist === "function" ? onPersist : null;

    this.running = false;
    this.projectId = "";
    this.policy = validateAutopilotPolicy({});
    this.startedAt = null;
    this.lastTickAt = null;
    this.nextPollAt = null;
    this.ticksCount = 0;
    this.issuesImported = 0;
    this.auditFixesQueued = 0;
    this.ticketsProcessed = 0;
    this.ticketsShipped = 0;
    this.ticketsFailed = 0;
    this.consecutiveFailures = 0;
    this.circuitBroken = false;
    this.circuitBreakReason = "";
    this.lastError = "";
    this.pushTimestamps = [];
    this.history = [];
    this.tickInFlight = false;
    this.timer = null;
  }

  prunePushes(now = Date.now()) {
    const ref = Number(now);
    const cutoff = (Number.isFinite(ref) ? ref : Date.now()) - PUSH_WINDOW_MS;
    this.pushTimestamps = this.pushTimestamps.filter((ts) => Number.isFinite(ts) && ts >= cutoff);
  }

  recordPush(now = Date.now()) {
    const ts = Number(now);
    const ref = Number.isFinite(ts) ? ts : Date.now();
    this.pushTimestamps.push(ref);
    this.prunePushes(ref);
    this.persist(ref);
    return this.pushTimestamps.length;
  }

  getPushesLastHour(now = Date.now()) {
    this.prunePushes(now);
    return this.pushTimestamps.length;
  }

  persist(now = Date.now()) {
    if (!this.onPersist) return;
    try {
      this.onPersist(this.getStatus(now));
    } catch {
      return;
    }
  }

  hydrate(savedState = null) {
    if (!savedState || typeof savedState !== "object") {
      return this.getStatus();
    }
    this.clearTimer();
    this.running = false;
    this.projectId = typeof savedState.projectId === "string" ? savedState.projectId.trim() : "";
    this.policy = validateAutopilotPolicy(savedState.policy);
    this.pushTimestamps = Array.isArray(savedState.pushTimestamps)
      ? savedState.pushTimestamps.map(Number).filter((ts) => Number.isFinite(ts) && ts > 0)
      : [];
    this.prunePushes();
    this.ticksCount = toNonNegInt(savedState.ticksCount);
    this.issuesImported = toNonNegInt(savedState.issuesImported);
    this.auditFixesQueued = toNonNegInt(savedState.auditFixesQueued);
    this.ticketsProcessed = toNonNegInt(savedState.ticketsProcessed);
    this.ticketsShipped = toNonNegInt(savedState.ticketsShipped);
    this.ticketsFailed = toNonNegInt(savedState.ticketsFailed);
    this.consecutiveFailures = toNonNegInt(savedState.consecutiveFailures);
    this.circuitBroken = Boolean(savedState.circuitBroken);
    this.circuitBreakReason = typeof savedState.circuitBreakReason === "string" ? savedState.circuitBreakReason : "";
    this.lastError = typeof savedState.lastError === "string" ? savedState.lastError : "";
    this.startedAt = toNullableTime(savedState.startedAt);
    this.lastTickAt = toNullableTime(savedState.lastTickAt);
    this.nextPollAt = toNullableTime(savedState.nextPollAt);
    this.history = Array.isArray(savedState.history)
      ? savedState.history
        .filter((entry) => entry && typeof entry === "object")
        .map((entry) => ({ ...entry }))
        .slice(-MAX_HISTORY_ENTRIES)
      : [];
    return this.getStatus();
  }

  resetCircuitBreaker(reason = "manual_reset") {
    const now = Date.now();
    this.circuitBroken = false;
    this.circuitBreakReason = "";
    this.consecutiveFailures = 0;
    this.lastError = "";
    const entry = {
      type: "breaker_reset",
      reason: String(reason || "manual_reset"),
      projectId: this.projectId,
      at: now
    };
    this.appendHistory(entry);
    this.persist(now);
    const status = this.getStatus(now);
    this.emitEvent({ ...entry, status });
    return { ok: true, status };
  }

  appendHistory(entry) {
    this.history.push(entry);
    if (this.history.length > MAX_HISTORY_ENTRIES) {
      this.history = this.history.slice(this.history.length - MAX_HISTORY_ENTRIES);
    }
  }

  emitEvent(event) {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      return;
    }
  }

  clearTimer() {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  start(projectId, rawPolicy = {}) {
    const id = typeof projectId === "string" ? projectId.trim() : "";
    if (!id) {
      return { ok: false, error: "projectId is required" };
    }
    this.clearTimer();
    const now = Date.now();
    this.projectId = id;
    this.policy = validateAutopilotPolicy(rawPolicy);
    this.circuitBroken = false;
    this.circuitBreakReason = "";
    this.consecutiveFailures = 0;
    this.lastError = "";
    this.running = true;
    this.startedAt = now;
    this.nextPollAt = now + this.policy.pollIntervalSec * 1000;

    this.timer = setInterval(() => {
      this.runSingleTick();
    }, this.policy.pollIntervalSec * 1000);
    if (this.timer && typeof this.timer.unref === "function") {
      this.timer.unref();
    }

    const entry = {
      type: "started",
      projectId: this.projectId,
      at: now
    };
    this.appendHistory(entry);
    this.persist(now);
    const status = this.getStatus(now);
    this.emitEvent({ ...entry, status });
    return { ok: true, status };
  }

  stop(reason = "manual") {
    this.clearTimer();
    const now = Date.now();
    this.running = false;
    this.nextPollAt = null;
    const stopReason = typeof reason === "string" && reason.trim() ? reason.trim() : "manual";
    const entry = {
      type: "stopped",
      reason: stopReason,
      projectId: this.projectId,
      at: now
    };
    this.appendHistory(entry);
    this.persist(now);
    const status = this.getStatus(now);
    this.emitEvent({ ...entry, status });
    return { ok: true, status };
  }

  getStatus(now = Date.now()) {
    const pushesLastHour = this.getPushesLastHour(now);
    return {
      running: this.running,
      projectId: this.projectId,
      policy: { ...this.policy },
      startedAt: this.startedAt,
      lastTickAt: this.lastTickAt,
      nextPollAt: this.nextPollAt,
      ticksCount: this.ticksCount,
      issuesImported: this.issuesImported,
      auditFixesQueued: this.auditFixesQueued,
      ticketsProcessed: this.ticketsProcessed,
      ticketsShipped: this.ticketsShipped,
      ticketsFailed: this.ticketsFailed,
      consecutiveFailures: this.consecutiveFailures,
      circuitBroken: this.circuitBroken,
      circuitBreakReason: this.circuitBreakReason,
      lastError: this.lastError,
      pushesLastHour,
      pushTimestamps: [...this.pushTimestamps],
      history: this.history.map((entry) => ({ ...entry }))
    };
  }

  async runSingleTick(now = Date.now()) {
    if (!this.projectId) {
      return { ok: false, skipped: true, reason: "no_project" };
    }
    if (this.tickInFlight) {
      return { ok: true, skipped: true, reason: "tick_in_flight" };
    }

    this.tickInFlight = true;
    this.lastTickAt = now;
    this.ticksCount += 1;
    this.nextPollAt = this.running ? now + this.policy.pollIntervalSec * 1000 : null;

    try {
      const project = await this.loadProject?.(this.projectId);
      if (!project) {
        this.stop("project_missing");
        return { ok: false, skipped: true, reason: "project_missing" };
      }

      const hour = new Date(now).getHours();
      if (isWithinQuietHours(hour, this.policy.quietHoursStart, this.policy.quietHoursEnd)) {
        const entry = { type: "quiet_hours", hour, projectId: this.projectId, at: now };
        this.appendHistory(entry);
        this.persist(now);
        this.emitEvent({ ...entry, status: this.getStatus(now) });
        return { ok: true, skipped: true, reason: "quiet_hours" };
      }

      const rawSpend = await this.getDailySpendUsd?.(this.projectId, project);
      const dailySpendUsd = Number(rawSpend) || 0;
      if (this.policy.maxDailyBudgetUsd > 0 && dailySpendUsd >= this.policy.maxDailyBudgetUsd) {
        this.circuitBroken = true;
        this.circuitBreakReason = "daily_budget_exceeded";
        this.lastError = "daily_budget_exceeded";
        this.stop("daily_budget_exceeded");
        return { ok: false, circuitBroken: true, reason: "daily_budget_exceeded", dailySpendUsd };
      }

      const issueRes = await this.queueIssues?.(this.projectId, this.policy);
      const importedCount = Number(issueRes?.importedCount);
      if (Number.isFinite(importedCount) && importedCount > 0) {
        this.issuesImported += Math.floor(importedCount);
      }

      const refreshedProject = this.loadProject ? await this.loadProject(this.projectId) : project;
      const queuedCount = countQueuedTickets(refreshedProject || project);
      if (this.policy.autoQueueAuditFixes === true && queuedCount === 0) {
        const auditRes = await this.queueAuditFixes?.(this.projectId, this.policy);
        const rawAuditQueued = auditRes?.queuedCount ?? auditRes?.count ?? auditRes?.addedCount;
        if (rawAuditQueued !== undefined && rawAuditQueued !== null) {
          const auditCount = Number(rawAuditQueued);
          if (Number.isFinite(auditCount) && auditCount > 0) {
            this.auditFixesQueued += Math.floor(auditCount);
          }
        } else if (auditRes?.ok === true || auditRes?.queued === true) {
          this.auditFixesQueued += 1;
        }
      }

      const execRes = await this.executeNextTicket?.(this.projectId, {
        policy: this.policy,
        pushesLastHour: this.getPushesLastHour(now),
        dailySpendUsd
      });

      if (!execRes || execRes.idle) {
        const entry = { type: "idle", projectId: this.projectId, at: now };
        this.appendHistory(entry);
        this.persist(now);
        this.emitEvent({ ...entry, status: this.getStatus(now) });
        return { ok: true, idle: true };
      }

      this.ticketsProcessed += 1;
      if (execRes.pushed) {
        this.recordPush(now);
      }

      let outcome = "failed";
      if (execRes.status === "SHIPPED" || execRes.ok === true) {
        outcome = "shipped";
        this.ticketsShipped += 1;
        this.consecutiveFailures = 0;
      } else if (execRes.status === "HUMAN_REVIEW") {
        outcome = "human_review";
        this.consecutiveFailures = 0;
      } else {
        this.ticketsFailed += 1;
        this.consecutiveFailures += 1;
        this.lastError = String(execRes.error || execRes.status || "ticket_failed");
        if (this.consecutiveFailures >= CIRCUIT_BREAK_FAILURE_THRESHOLD) {
          this.circuitBroken = true;
          this.circuitBreakReason = "consecutive_failures";
          this.stop("consecutive_failures");
        }
      }

      const entry = {
        type: "ticket",
        outcome,
        ticketId: typeof execRes.ticketId === "string" ? execRes.ticketId : "",
        pushed: Boolean(execRes.pushed),
        projectId: this.projectId,
        at: now
      };
      if (typeof execRes.branch === "string" && execRes.branch) {
        entry.branch = execRes.branch;
      }
      if (typeof execRes.prUrl === "string" && execRes.prUrl) {
        entry.prUrl = execRes.prUrl;
      }
      if (execRes.attempts !== undefined && execRes.attempts !== null) {
        const attemptsNum = Number(execRes.attempts);
        if (Number.isFinite(attemptsNum)) {
          entry.attempts = attemptsNum;
        }
      }
      if (typeof execRes.healedOnRetry === "boolean") {
        entry.healedOnRetry = execRes.healedOnRetry;
      }
      this.appendHistory(entry);
      this.persist(now);
      const status = this.getStatus(now);
      this.emitEvent({ ...entry, result: execRes, status });
      return { ok: true, result: execRes, status };
    } catch (err) {
      const errorMessage = String(err?.message || err || "tick_error");
      this.ticketsFailed += 1;
      this.consecutiveFailures += 1;
      this.lastError = errorMessage;
      const entry = {
        type: "error",
        error: errorMessage,
        projectId: this.projectId,
        at: now
      };
      this.appendHistory(entry);
      if (this.consecutiveFailures >= CIRCUIT_BREAK_FAILURE_THRESHOLD) {
        this.circuitBroken = true;
        this.circuitBreakReason = "consecutive_failures";
        this.stop("consecutive_failures");
      }
      this.persist(now);
      const status = this.getStatus(now);
      this.emitEvent({ ...entry, status });
      return { ok: false, error: errorMessage, status };
    } finally {
      this.tickInFlight = false;
    }
  }
}
