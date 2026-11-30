import { readDailyLog, computeTotalClaimedMs } from '../core/daily-log.js';
import { computeWorkingDate, roundingMinutesFor } from '../core/config.js';
import { toStoredSessionDetail } from '../core/session-detail.js';
import { DayStatus } from '../core/types.js';
import { MonthDayStatus } from '../core/types.js';
import type {
  AppConfig,
  DailyLog,
  MonthDaySummary,
  MonthDayTask,
  MonthResponse,
  TaskDayReport,
  TempoWorklog,
} from '../core/types.js';
import { buildReport, clampPastOpenSession } from './report-builder.js';
import { loadPushLog, loadTombstones } from './push-log.js';
import { loadMonthSnapshot } from './tempo-snapshot.js';
import { computeDayDrift } from './reconcile.js';
import { buildMonthModel } from './sync-state.js';

export interface MonthBuildOptions {
  // Today, while a session is open: the day reads as tracking.
  readonly trackingDate?: string | null;
}

/** First/last calendar day of a month as YYYY-MM-DD. */
export function getMonthRange(year: number, month: number): { from: string; to: string } {
  const mm = String(month).padStart(2, '0');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${year}-${mm}-01`,
    to: `${year}-${mm}-${String(lastDay).padStart(2, '0')}`,
  };
}

/** Parse "YYYY-MM" → {year, month} or null when malformed/out of range. */
export function parseYearMonth(value: string): { year: number; month: number } | null {
  const match = value.match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

// Flag-based fallback (no Tempo snapshot): sync state from the daily log
// alone. Confirmed is dead but old files may still carry it — anything not
// pushed counts as draft.
function deriveDayStatus(log: DailyLog | null): MonthDayStatus {
  if (!log) return MonthDayStatus.None;
  if (log.status === DayStatus.Pushed) return MonthDayStatus.Pushed;
  return log.pushedAt ? MonthDayStatus.Outdated : MonthDayStatus.Pending;
}

// Diff-based status: parity with the snapshot IS pushed, drift on a pushed
// day IS outdated — regardless of what the local flag says. Self-heals both
// stuck-Outdated (edit reverted → parity) and false-Pushed (remote edits).
function deriveDayStatusFromDrift(log: DailyLog, drift: readonly string[]): MonthDayStatus {
  if (drift.length === 0) return log.pushedAt ? MonthDayStatus.Pushed : MonthDayStatus.Pending;
  return log.pushedAt ? MonthDayStatus.Outdated : MonthDayStatus.Pending;
}

function toMonthDayTask(entry: TaskDayReport): MonthDayTask {
  return {
    task: entry.task,
    seconds: entry.totalSeconds,
    kind: entry.kind,
    sessionCount: entry.sessionCount,
    ...(entry.entryId !== undefined ? { entryId: entry.entryId } : {}),
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.activity !== undefined ? { activity: entry.activity } : {}),
  };
}

/**
 * Month aggregate for the timesheets tab: daily logs + the push view of each
 * day (rounded task lines, session-born entries folded). Pure disk read — no
 * Tempo calls, works offline. The caller is responsible for flushing today's
 * live log to disk first when the month includes today.
 */
export function buildMonthResponse(year: number, month: number, config: AppConfig, options: MonthBuildOptions = {}): MonthResponse {
  const { from, to } = getMonthRange(year, month);

  const report = buildReport(from, to, config);
  const tasksByDate = new Map<string, MonthDayTask[]>();
  const entriesByDate = new Map<string, TaskDayReport[]>();
  for (const entry of report) {
    const list = tasksByDate.get(entry.date) ?? [];
    list.push(toMonthDayTask(entry));
    tasksByDate.set(entry.date, list);
    const raw = entriesByDate.get(entry.date) ?? [];
    raw.push(entry);
    entriesByDate.set(entry.date, raw);
  }

  const lastDay = parseInt(to.slice(8), 10);
  const logs: { date: string; log: DailyLog | null }[] = [];
  for (let dayNum = 1; dayNum <= lastDay; dayNum++) {
    const date = `${from.slice(0, 8)}${String(dayNum).padStart(2, '0')}`;
    logs.push({ date, log: readDailyLog(date) });
  }

  // With a Tempo snapshot on disk the statuses come from the actual diff;
  // without one they fall back to the local pushed-flags.
  const snapshot = loadMonthSnapshot(year, month);
  const snapById = snapshot
    ? new Map<number, TempoWorklog>(snapshot.worklogs.map(w => [w.tempoWorklogId, w]))
    : null;
  const pushLog = snapshot ? loadPushLog() : {};
  const tombstones = snapshot ? loadTombstones() : [];
  const model = buildMonthModel({ days: logs, report, pushLog, tombstones, snapshot, trackingDate: options.trackingDate ?? null });

  // Foreign worklogs — in Tempo, owned by nobody and claimed by no line (an
  // identity twin or a ticket move is ours): read-only mirror rows, counted
  // into the day totals. They never affect day statuses or the push.
  if (snapshot) {
    for (const wl of model.foreign) {
      const list = tasksByDate.get(wl.startDate) ?? [];
      list.push({
        task: snapshot.issueKeys?.[String(wl.issueId)] ?? `issue #${wl.issueId}`,
        seconds: wl.timeSpentSeconds,
        kind: 'foreign',
        sessionCount: 0,
        tempoWorklogId: wl.tempoWorklogId,
        ...(wl.description !== undefined ? { description: wl.description } : {}),
        ...(wl.activity !== undefined ? { activity: wl.activity } : {}),
      });
      tasksByDate.set(wl.startDate, list);
    }
  }

  const days: MonthDaySummary[] = [];
  const totals = {
    claimedMs: 0,
    reportedSeconds: 0,
    daysWithData: 0,
    pendingDays: 0,
    outdatedDays: 0,
    pushedDays: 0,
  };
  let lastPushAt: string | null = null;
  const today = computeWorkingDate(Date.now(), config.boundaryHour, config.timezone);

  for (const { date, log } of logs) {
    const tasks = tasksByDate.get(date) ?? [];
    const claimedMs = log ? computeTotalClaimedMs(log) : 0;
    const reportedSeconds = tasks.reduce((sum, t) => sum + t.seconds, 0);

    // Drift also covers a fully-cleared pushed day (file deleted, tombstones
    // alive in Tempo): without this the pending remote delete would hide
    // behind status 'none' and never count into the push badge.
    const tombstonesAlive = snapById !== null
      && tombstones.some(t => t.date === date && snapById.has(t.tempoWorklogId));
    const drift = snapById && (log || tombstonesAlive)
      ? computeDayDrift(date, entriesByDate.get(date) ?? [], pushLog, snapById, tombstones)
      : null;
    const status = drift !== null
      ? (log
        ? deriveDayStatusFromDrift(log, drift)
        : (drift.length > 0 ? MonthDayStatus.Outdated : MonthDayStatus.None))
      : deriveDayStatus(log);

    days.push({
      date,
      dayType: log?.dayType ?? null,
      status,
      claimedMs,
      reportedSeconds,
      taskCount: new Set(tasks.map(t => t.task)).size,
      tasks,
      pushedAt: log?.pushedAt ?? null,
      ...(drift !== null ? { drift } : {}),
      syncState: model.days.get(date)!.state,
      conflicts: model.days.get(date)!.conflicts,
      // Past days end an unclosed session where it was last seen — the same
      // clamp the report applies, so the card's sums match the push lines.
      sessions: (log?.sessions ?? []).map(s => toStoredSessionDetail(clampPastOpenSession(s, date < today))),
      entries: log?.manualEntries ?? [],
    });

    totals.claimedMs += claimedMs;
    totals.reportedSeconds += reportedSeconds;
    if (log) totals.daysWithData++;
    if (status === MonthDayStatus.Pending) totals.pendingDays++;
    if (status === MonthDayStatus.Outdated) totals.outdatedDays++;
    if (status === MonthDayStatus.Pushed) totals.pushedDays++;
    if (log?.pushedAt && (!lastPushAt || log.pushedAt > lastPushAt)) {
      lastPushAt = log.pushedAt;
    }
  }

  return {
    year, month, from, to, days, totals, lastPushAt,
    syncedAt: snapshot?.fetchedAt ?? null,
    roundingMinutes: roundingMinutesFor(config.report, from),
  };
}
