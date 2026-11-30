import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { SessionTracker } from './core/session-tracker.js';
import type { TimerTracker } from './core/timer-tracker.js';
import {
  computeEffectiveDuration,
  computeTotalPauseDuration,
  computeTotalClaimedMs,
  computeTotalManualEntryMs,
  computeActiveIntervals,
  computeDaySummary,
  resolveUiDayStart,
  readDailyLog,
  getOpenPause,
  isAddedEntry,
  resolveManualEntryTarget,
  listAvailableDates,
  isBareDevelopment,
} from './core/daily-log.js';
import { toStoredSessionDetail } from './core/session-detail.js';
import { resolveActivityTypes } from './push/activity-types.js';
import {
  addEntryOnDate,
  setAddedOnDate,
  editEntryOnDate,
  deleteEntryOnDate,
  deleteSessionOnDate,
  deleteTaskOnDate,
} from './core/day-edit.js';
import { loadFavorites, saveFavorites, addFavorite, removeFavorite } from './core/favorites.js';
import {
  isJiraConfigured, searchIssues, fetchInProgressIssues, checkIssueExists,
  loadCachedSummaries, backfillIssueSummaries, fetchProjects,
  fetchMyself, JiraApiError,
} from './push/jira-client.js';
import { TempoClient, TempoApiError } from './push/tempo-client.js';
import { buildMonthResponse } from './push/month-report.js';
import { getDefaultFromDate, getDefaultToDate } from './push/report-builder.js';
import { runPush } from './push/tempo-pusher.js';
import { recordEntryDeletion } from './push/push-log.js';
import { importTempoWorklogs, type ImportEntryInput } from './push/tempo-import.js';
import { syncTempoMonth, type LiveToday, type TempoEntryValues } from './push/tempo-sync.js';
import { resolveConflict } from './push/tempo-resolve.js';
import { resolveMonthSchedule, scheduleUnavailable } from './push/tempo-schedule.js';
import { resolveMonthApproval, approvalUnavailable, dayEditRefusal } from './push/tempo-approvals.js';
import { resolveYearBalance, balanceUnavailable } from './push/tempo-balance.js';
import {
  computeWorkingDate,
  buildPatchedConfig,
  writeConfig,
  writeSecrets,
  loadSecrets,
  tryLoadSecrets,
} from './core/config.js';
import {
  MAX_BODY_BYTES,
  API_VERSION,
  JIRA_TOKEN_SETTINGS_URL,
  TEMPO_TOKEN_SETTINGS_PATH,
  OUTLOOK_SHARED_CALENDARS_URL,
  MS_PER_MINUTE,
  MS_PER_SECOND,
  MAX_ENTRY_MINUTES,
  CALENDAR_FUTURE_MODE_MAX_AGE_MS,
  CALENDAR_ENSURE_FRESH_WAIT_MS,
  DEFAULT_MANUAL_ACTIVITY,
  DEFAULT_REVIEW_MINUTES,
  REVIEW_ACTIVITY,
  REVIEW_DESCRIPTION,
  SUGGESTION_SOURCE_MEETING,
  SUGGESTION_SOURCE_REVIEW,
  JIRA_SEARCH_MIN_QUERY_LENGTH,
  TEST_NOTIFICATION_DEFAULT_MINUTES,
  TEST_NOTIFICATION_MAX_MINUTES,
} from './core/constants.js';
import { deriveSuggestions, meetingSourceRef, parseMeetingSourceRef, reviewSourceRef } from './core/suggestions.js';
import { dismissSuggestionKey, loadSuggestionsState } from './core/suggestions-state.js';
import {
  learnFromAccept,
  learnFromEdit,
  loadMeetingAssociations,
  muteSeries,
  resolveSuggestion,
  unmuteAllSeries,
  unmuteSeries,
} from './core/meeting-associations.js';
import type { NotificationCenter } from './core/notification-center.js';
import type { CalendarCollector } from './collectors/calendar-collector.js';
import type {
  AppConfig,
  ApiResponse,
  StatusResponse,
  SessionSummary,
  TodayResponse,
  SessionDetail,
  PauseResponse,
  ResumeResponse,
  StopResponse,
  SensitivityResponse,
  SessionDeleteResponse,
  SessionStopResponse,
  TaskDeleteResponse,
  ManualEntry,
  ManualEntryResponse,
  ManualAddedResponse,
  ManualEntryDeleteResponse,
  TimersResponse,
  TimerActionResponse,
  FavoritesResponse,
  FavoriteAddResponse,
  FavoriteRemoveResponse,
  JiraSearchResponse,
  JiraProjectsResponse,
  ActivityTypesResponse,
  DaysResponse,
  Session,
  Secrets,
  SettingsResponse,
  AddRepoResponse,
  ResolveReposResponse,
  UpdateCheckResponse,
  UpdateApplyResponse,
  WatchingRepo,
  DailyLog,
  MonthResponse,
  PushResponse,
  TempoScheduleResponse,
  TempoApprovalResponse,
  TempoBalanceResponse,
  TempoSyncResponse,
  TempoImportResponse,
  TempoResolveResponse,
  NotificationsResponse,
  NotificationAckResponse,
  NotificationTestResponse,
  NotificationAckAction,
  CalendarRefreshResponse,
  SuggestionsResponse,
  SuggestionAcceptResponse,
  SuggestionTimerResponse,
  SuggestionsMutedResponse,
  SuggestionUnmuteResponse,
  BrowsersResponse,
  OpenUrlResponse,
  SetupResponse,
  SetupValidateRequest,
  SetupValidateResponse,
  SetupProbeResult,
} from './core/types.js';
import { isGitRepo, repoPathKey, scanForRepos } from './collectors/repo-scanner.js';
import { listInstalledBrowsers, openUrlInBrowser } from './core/browser-registry.js';
import { ApiErrorCode, ClosedBy, DayStatus, ResolveSide, SensitivityLevel, SessionState } from './core/types.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isAckAction(value: string): value is NotificationAckAction {
  return value === 'shown' || value === 'opened' || value === 'hidden';
}

/** Wizard-facing message for a failed credential probe. */
function describeProbeError(err: unknown, service: string): string {
  if (err instanceof JiraApiError || err instanceof TempoApiError) {
    if (err.status === 401) return 'Authentication failed — check the token' + (service === 'Jira' ? ' and email' : '');
    if (err.status === 403) return 'Token accepted but access denied — check token permissions';
    return `${service} answered HTTP ${err.status}`;
  }
  // fetch network failure / invalid URL
  return `Cannot reach ${service} — check the URL and your network`;
}

export interface HttpServerDeps {
  readonly sessionTracker: SessionTracker;
  /** Manual timers of the live day — actions and the island's data. */
  readonly timerTracker: TimerTracker;
  readonly config: AppConfig;
  readonly stopCallback: () => Promise<void>;
  readonly getStartedAt: () => number;
  readonly getCurrentDate: () => string;
  /**
   * Forces an immediate evaluator tick — used after mutating actions so the
   * next read reflects leadership/auto-pause decisions without waiting for
   * the scheduled poll interval.
   */
  readonly forceTick: () => Promise<void>;
  /** Hot-apply config patch (serialized through tickQueue inside Daemon). */
  readonly applyConfigUpdate: (patch: Partial<AppConfig>) => Promise<void>;
  /** Add a repo to the tracked list (persists config.json on success). */
  readonly addRepo: (path: string) => Promise<{ ok: boolean; error?: string }>;
  /** Remove a repo (closes its open sessions, persists config.json). */
  readonly removeRepo: (path: string) => Promise<{ ok: boolean; error?: string }>;
  /** Installed daemon version (from package.json on disk). */
  readonly getVersion: () => string;
  /** Ask npm registry whether a newer daemon exists. */
  readonly checkUpdate: () => Promise<UpdateCheckResponse>;
  /** Install latest + graceful self-restart (skips the quiet window). */
  readonly applyUpdate: () => Promise<UpdateApplyResponse>;
  /** Repos on a task branch as of the last poll — watching-card synthesis. */
  readonly getWatchingRepos: () => readonly WatchingRepo[];
  /** Branch of every tracked repo as of the last poll (repo name → branch). */
  readonly getRepoBranches: () => ReadonlyMap<string, string>;
  /** Desktop-notification rules + delivery state (lazy-evaluated on GET). */
  readonly notificationCenter: NotificationCenter;
  /** Outlook ICS feed collector (meeting suggestions groundwork). */
  readonly calendarCollector: CalendarCollector;
  /** Secrets were rewritten via the API — holders of a startup copy reload. */
  readonly onSecretsUpdated: () => void;
  /** Worklogs went out for the range — a submit may follow. */
  readonly onPushed?: (from: string, to: string) => void;
}

// ─── Watching-card synthesis (A-6) ─────────────────────────────────────
//
// The API session list is a live view: real sessions + candidates (honest
// PENDING) + a synthetic card per configured repo sitting on a task branch
// with neither. Synthetics exist ONLY in the response array — they never
// reach totals, intervals or the day summary.

/** Watching repos that still need a synthetic card (no session, no candidate). */
export function selectWatchingRepos(
  watching: readonly WatchingRepo[],
  occupiedRepos: ReadonlySet<string>,
): readonly WatchingRepo[] {
  return watching.filter(w => !occupiedRepos.has(w.repoName));
}

/** Synthetic PENDING card for a watched repo — zeros, the default sensitivity. */
export function buildWatchingCard(
  repo: WatchingRepo,
  sensitivity: SensitivityLevel,
  now: string,
): SessionDetail {
  return {
    id: `watch:${repo.repoName}`,
    repo: repo.repoName,
    task: repo.task,
    branch: repo.branch,
    state: SessionState.Pending,
    startedAt: now,
    activatedAt: null,
    lastSeenAt: now,
    paused: false,
    pauseSource: null,
    effectiveDurationMs: 0,
    score: 0,
    normalizedScore: 0,
    pauseEtaMs: null,
    isLeader: false,
    sensitivity,
    closedBy: null,
    evidence: { commits: 0, reflogEvents: 0, linesAdded: 0, linesRemoved: 0, filesChanged: 0 },
    pauseCount: 0,
    totalPauseDurationMs: 0,
  };
}

export class HttpServer {
  private server: Server | null = null;
  private readonly port: number;
  private readonly deps: HttpServerDeps;

  public constructor(port: number, deps: HttpServerDeps) {
    this.port = port;
    this.deps = deps;
  }

  public async start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.server = createServer((req, res) => void this.handleRequest(req, res));

      this.server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          reject(new Error(`Port ${this.port} already in use`));
        } else {
          reject(err);
        }
      });

      this.server.listen(this.port, '127.0.0.1', () => resolve());
    });
  }

  public async stop(): Promise<void> {
    return new Promise<void>((resolve) => {
      if (!this.server) { resolve(); return; }
      this.server.close(() => resolve());
    });
  }

  // ─── Router ─────────────────────────────────────────────────────────

  private setCorsHeaders(res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const method = req.method ?? 'GET';
    const path = url.pathname;

    this.setCorsHeaders(res);

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Whatever is read or changed next sees the timers' minutes as of now.
      this.deps.timerTracker.credit();

      if (method === 'GET' && path === '/api/status') {
        return this.sendJson(res, 200, this.handleStatus());
      }
      if (method === 'GET' && path === '/api/today') {
        return this.sendJson(res, 200, this.handleToday());
      }
      if (method === 'POST' && path === '/api/pause') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handlePause(body));
      }
      if (method === 'POST' && path === '/api/resume') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleResume(body));
      }
      if (method === 'POST' && path === '/api/sensitivity') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleSensitivity(body));
      }
      if (method === 'POST' && path === '/api/session/stop') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleSessionStop(body));
      }
      if (method === 'POST' && path === '/api/session/delete') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleSessionDelete(body));
      }
      if (method === 'POST' && path === '/api/task/delete') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleTaskDelete(body));
      }
      if (method === 'POST' && path === '/api/manual-entry') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleAddManualEntry(body));
      }
      if (method === 'POST' && path === '/api/manual-entry/update') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleUpdateManualEntry(body));
      }
      if (method === 'POST' && path === '/api/manual-added') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleSetManualAdded(body));
      }
      if (method === 'POST' && path === '/api/manual-entry/delete') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleDeleteManualEntry(body));
      }
      if (method === 'GET' && path === '/api/timers') {
        return this.sendJson(res, 200, this.handleTimers());
      }
      if (method === 'POST' && path.startsWith('/api/timer/')) {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleTimerAction(path.slice('/api/timer/'.length), body));
      }
      if (method === 'GET' && path === '/api/favorites') {
        return this.sendJson(res, 200, this.handleGetFavorites());
      }
      if (method === 'POST' && path === '/api/favorites') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleAddFavorite(body));
      }
      if (method === 'POST' && path === '/api/favorites/remove') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, this.handleRemoveFavorite(body));
      }
      if (method === 'GET' && path === '/api/jira/search') {
        const query = url.searchParams.get('q') ?? '';
        return this.sendJson(res, 200, await this.handleJiraSearch(query));
      }
      if (method === 'GET' && path === '/api/jira/in-progress') {
        return this.sendJson(res, 200, await this.handleJiraInProgress());
      }
      if (method === 'GET' && path === '/api/jira/projects') {
        return this.sendJson(res, 200, this.handleGetJiraProjects());
      }
      if (method === 'POST' && path === '/api/jira/projects/refresh') {
        return this.sendJson(res, 200, await this.handleRefreshJiraProjects());
      }
      if (method === 'GET' && path === '/api/activity-types') {
        return this.sendJson(res, 200, await this.handleActivityTypes());
      }
      if (method === 'POST' && path === '/api/activity-types/refresh') {
        return this.sendJson(res, 200, await this.handleRefreshActivityTypes());
      }
      if (method === 'GET' && path === '/api/day') {
        const date = url.searchParams.get('date');
        return this.sendJson(res, 200, this.handleDay(date));
      }
      if (method === 'GET' && path === '/api/days') {
        return this.sendJson(res, 200, this.handleDays());
      }
      if (method === 'GET' && path === '/api/month') {
        return this.sendJson(res, 200, this.handleMonth(url));
      }
      if (method === 'POST' && path === '/api/push') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handlePush(body));
      }
      if (method === 'POST' && path === '/api/tempo-sync') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleTempoSync(body));
      }
      if (method === 'POST' && path === '/api/tempo-import') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleTempoImport(body));
      }
      if (method === 'POST' && path === '/api/tempo/resolve') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleTempoResolve(body));
      }
      if (method === 'GET' && path === '/api/tempo/schedule') {
        return this.sendJson(res, 200, await this.handleTempoSchedule(url));
      }
      if (method === 'GET' && path === '/api/tempo/approval') {
        return this.sendJson(res, 200, await this.handleTempoApproval(url));
      }
      if (method === 'GET' && path === '/api/tempo/balance') {
        return this.sendJson(res, 200, await this.handleTempoBalance(url));
      }
      if (method === 'POST' && path === '/api/stop') {
        const response: ApiResponse<StopResponse> = { ok: true, data: { message: 'Daemon stopping...' } };
        this.sendJson(res, 200, response);
        setImmediate(() => void this.deps.stopCallback());
        return;
      }
      if (method === 'GET' && path === '/api/setup') {
        return this.sendJson(res, 200, this.handleGetSetup());
      }
      if (method === 'POST' && path === '/api/setup/validate') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleSetupValidate(body));
      }
      if (method === 'GET' && path === '/api/settings') {
        return this.sendJson(res, 200, this.handleGetSettings());
      }
      if (method === 'GET' && path === '/api/browsers') {
        return this.sendJson(res, 200, await this.handleBrowsers());
      }
      if (method === 'POST' && path === '/api/open') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, this.handleOpenUrl(body));
      }
      if (method === 'POST' && path === '/api/settings') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handlePostSettings(body));
      }
      if (method === 'POST' && path === '/api/repo') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleAddRepo(body));
      }
      if (method === 'POST' && path === '/api/repo/resolve') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleResolveRepos(body));
      }
      if (method === 'POST' && path === '/api/repo/remove') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleRemoveRepo(body));
      }
      if (method === 'GET' && path === '/api/notifications') {
        return this.sendJson(res, 200, this.handleNotifications());
      }
      if (method === 'POST' && path === '/api/notifications/ack') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, this.handleNotificationAck(body));
      }
      if (method === 'POST' && path === '/api/notifications/test') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, this.handleNotificationTest(body));
      }
      if (method === 'POST' && path === '/api/calendar/refresh') {
        return this.sendJson(res, 200, await this.handleCalendarRefresh());
      }
      if (method === 'GET' && path === '/api/suggestions') {
        return this.sendJson(res, 200, await this.handleSuggestions(url));
      }
      if (method === 'POST' && path === '/api/suggestions/accept') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleSuggestionAccept(body));
      }
      if (method === 'POST' && path === '/api/suggestions/timer') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, await this.handleSuggestionTimer(body));
      }
      if (method === 'POST' && path === '/api/suggestions/dismiss') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, this.handleSuggestionDismiss(body));
      }
      if (method === 'POST' && path === '/api/suggestions/mute') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, this.handleSuggestionMute(body));
      }
      if (method === 'GET' && path === '/api/suggestions/muted') {
        return this.sendJson(res, 200, this.handleSuggestionsMuted());
      }
      if (method === 'POST' && path === '/api/suggestions/unmute') {
        const body = await this.readBody(req);
        return this.sendJson(res, 200, this.handleSuggestionUnmute(body));
      }
      if (method === 'GET' && path === '/api/update/check') {
        try {
          const data = await this.deps.checkUpdate();
          return this.sendJson(res, 200, { ok: true, data });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return this.sendJson(res, 200, { ok: false, error: `Update check failed: ${message}` });
        }
      }
      if (method === 'POST' && path === '/api/update/apply') {
        try {
          const data = await this.deps.applyUpdate();
          return this.sendJson(res, 200, { ok: true, data });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return this.sendJson(res, 200, { ok: false, error: `Update failed: ${message}` });
        }
      }

      this.sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 500, { ok: false, error: message });
    }
  }

  // ─── Handlers ─────────────────────────────────────────────────────

  private handleStatus(): ApiResponse<StatusResponse> {
    const tracker = this.deps.sessionTracker;
    const openSessions = tracker.getOpenSessions();
    const { candidates, watching, now } = this.collectLiveExtras();
    const summaries: SessionSummary[] = [
      ...openSessions.map(s => this.toSessionSummary(s, tracker)),
      ...candidates.map(s => this.toSessionSummary(s, tracker)),
      ...watching.map(w => buildWatchingCard(w, tracker.getDefaultSensitivity(), now)),
    ];
    const jiraBaseUrl = tryLoadSecrets()?.Jira_BaseUrl?.trim() || undefined;

    return {
      ok: true,
      data: {
        running: true,
        pid: process.pid,
        version: this.deps.getVersion(),
        date: this.deps.getCurrentDate(),
        uptime: Math.floor((Date.now() - this.deps.getStartedAt()) / 1000),
        openSessions: summaries,
        calendar: this.deps.calendarCollector.getStatus(),
        ...(jiraBaseUrl ? { jiraBaseUrl } : {}),
      },
    };
  }

  private async handleCalendarRefresh(): Promise<ApiResponse<CalendarRefreshResponse>> {
    try {
      const data = await this.deps.calendarCollector.refresh();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Meeting suggestions ──────────────────────────────────────────

  /** Today reads the tracker's in-memory log; past days come from disk. */
  private getLogForDate(date: string): DailyLog | null {
    return date === this.deps.getCurrentDate()
      ? this.deps.sessionTracker.getDailyLog()
      : readDailyLog(date);
  }

  private computeSuggestions(date: string, includeFuture: boolean = false): SuggestionsResponse {
    // Only today's rows are ongoing; a closed month starts no timer.
    const live = date === this.deps.getCurrentDate();
    const timersOffered = live && !this.deps.sessionTracker.isMonthLocked();
    const day = deriveSuggestions({
      date,
      instances: this.deps.calendarCollector.getInstances(),
      log: this.getLogForDate(date),
      dismissedKeys: new Set(Object.keys(loadSuggestionsState().dismissed)),
      hidePrivate: this.deps.config.calendar.hidePrivate,
      nowMs: Date.now(),
      associations: loadMeetingAssociations(),
      includeFuture,
      ...(live ? { repoBranches: this.deps.getRepoBranches() } : {}),
      ...(timersOffered ? { suggestedTimers: this.deps.config.timer.suggested } : {}),
    });
    const keys = day.suggestions.flatMap(s => [
      ...(s.resolved ? [s.resolved.task] : []),
      ...(s.candidates?.map(c => c.task) ?? []),
    ]);
    return keys.length === 0 ? day : { ...day, issueSummaries: this.cachedSummariesFor(keys, true) };
  }

  private async handleSuggestions(url: URL): Promise<ApiResponse<SuggestionsResponse>> {
    const date = url.searchParams.get('date') ?? this.deps.getCurrentDate();
    if (!DATE_RE.test(date)) return { ok: false, error: 'Invalid date. Use YYYY-MM-DD' };
    const includeFuture = url.searchParams.get('includeFuture') === '1';
    // Only today has a future; the wait keeps a stale cache from showing
    // rows the very next fetch would erase.
    if (includeFuture && date === this.deps.getCurrentDate()) {
      await this.deps.calendarCollector.ensureFresh(CALENDAR_FUTURE_MODE_MAX_AGE_MS, CALENDAR_ENSURE_FRESH_WAIT_MS);
    }
    return { ok: true, data: this.computeSuggestions(date, includeFuture) };
  }

  private async handleSuggestionAccept(body: Record<string, unknown>): Promise<ApiResponse<SuggestionAcceptResponse>> {
    const uid = typeof body.uid === 'string' ? body.uid : '';
    const date = typeof body.date === 'string' ? body.date : '';
    if (!uid) return { ok: false, error: 'Missing uid' };
    if (!DATE_RE.test(date)) return { ok: false, error: 'Invalid date. Use YYYY-MM-DD' };
    const today = this.deps.getCurrentDate();
    if (date > today) return { ok: false, error: `Cannot log on a future date (${date} > ${today})` };
    const refusal = await this.editRefusal(date, true);
    if (refusal) return { ok: false, error: refusal };

    const bodyTask =typeof body.task === 'string' ? body.task.trim() : '';
    const bodyActivity = typeof body.activity === 'string' && body.activity.trim() ? body.activity : '';
    const bodyDescription = typeof body.description === 'string' && body.description.trim() ? body.description : '';

    // Source lookup: a meeting instance first, then a review-checkout fact.
    const instance = this.deps.calendarCollector.getInstances().find(i => i.uid === uid && i.date === date);
    const review = instance ? null
      : this.getLogForDate(date)?.reviewCheckouts?.find(rc => rc.task === uid) ?? null;
    if (!instance && !review) return { ok: false, error: 'Suggestion not found for this uid and date' };

    let sourceRef: string;
    let task: string;
    let minutes: number;
    let activity: string;
    let description: string;
    let learn: (() => void) | null = null;

    if (instance) {
      // Omitted fields fall back to the learned resolution (an unambiguous one
      // only — candidates never auto-pick), then to the plain defaults.
      const isPrivate = instance.isPrivate === true;
      const resolution = resolveSuggestion(uid, instance.title, isPrivate, loadMeetingAssociations());
      task = bodyTask || resolution.resolved?.task || '';
      if (!task) return { ok: false, error: 'Missing task (no learned resolution for this meeting)' };

      sourceRef = meetingSourceRef(uid, date);
      const plannedMinutes = Math.max(1, Math.round((Date.parse(instance.end) - Date.parse(instance.start)) / MS_PER_MINUTE));
      minutes = typeof body.minutes === 'number' ? body.minutes : Math.min(plannedMinutes, MAX_ENTRY_MINUTES);
      activity = bodyActivity || resolution.resolved?.activity || DEFAULT_MANUAL_ACTIVITY;
      // Private titles never prefill the description; core rejects a
      // non-Development entry left without one, so the user must type it.
      description = bodyDescription
        || resolution.resolved?.description
        || (isPrivate ? '' : instance.title);
      const learned = { task, activity, description };
      learn = () => learnFromAccept({ uid, title: instance.title, isPrivate, ...learned });
    } else {
      // Review checkout: static defaults by design — no dwell, no learning.
      sourceRef = reviewSourceRef(uid, date);
      task = bodyTask || review!.task;
      minutes = typeof body.minutes === 'number' ? body.minutes : DEFAULT_REVIEW_MINUTES;
      activity = bodyActivity || REVIEW_ACTIVITY;
      description = bodyDescription || REVIEW_DESCRIPTION;
    }

    const existing = this.getLogForDate(date);
    if (existing?.manualEntries?.some(e => e.sourceRef === sourceRef)) {
      return { ok: false, error: instance ? 'Meeting is already logged' : 'Review is already logged' };
    }

    const jiraError = await this.validateTaskInJira(task);
    if (jiraError) return jiraError;

    try {
      if (date === today) {
        const tracker = this.deps.sessionTracker;
        const result = tracker.addManualEntry({ task, minutes, description, activity, sourceRef });
        if (!result.ok || !result.entry) return { ok: false, error: result.error };
        tracker.flush();
        learn?.();
        return {
          ok: true,
          data: {
            entry: this.toEntryData(result.entry, tracker.getDailyLog()),
            day: this.computeSuggestions(date, body.includeFuture === true),
          },
        };
      }
      const { entry, log } = addEntryOnDate(date, { task, minutes, description, activity, sourceRef }, this.deps.config);
      learn?.();
      return {
        ok: true,
        data: { entry: this.toEntryData(entry, log), day: this.computeSuggestions(date, body.includeFuture === true) },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * An ongoing suggestion taken by a timer — the widget's star row, Start
   * timer in the row's menu. With a ticket: a record with the suggestion's
   * activity and description and no minutes, fed by a new running timer.
   * Without one: a running timer without a ticket, named after the meeting.
   * The ticket is the learned one, or the one the request names — a ticket
   * picked for a row that has none (`task`, with its `activity`).
   * Either way the row is dismissed as well: whatever happens to the timer
   * later (Remove included), the suggestion does not come back.
   */
  private async handleSuggestionTimer(body: Record<string, unknown>): Promise<ApiResponse<SuggestionTimerResponse>> {
    const uid = typeof body.uid === 'string' ? body.uid : '';
    if (!uid) return { ok: false, error: 'Missing uid' };
    const today = this.deps.getCurrentDate();
    const date = typeof body.date === 'string' ? body.date : today;
    if (date !== today) return { ok: false, error: 'A suggested timer starts on the current day only' };

    const suggestion = this.computeSuggestions(today).suggestions.find(s => s.uid === uid);
    if (!suggestion) return { ok: false, error: 'Suggestion not found for this uid and date' };
    if (!suggestion.suggestedTimer) {
      return { ok: false, error: 'No suggested timer: the suggestion is not ongoing, or its suggested timer is switched off' };
    }

    const resolved = suggestion.resolved;
    const bodyTask = typeof body.task === 'string' ? body.task.trim() : '';
    const bodyActivity = typeof body.activity === 'string' ? body.activity.trim() : '';
    // The ticket and the activity as the accept form picks them; the text is
    // the row's own — whatever the meeting is shown as.
    const task = bodyTask || resolved?.task || null;
    const activity = bodyActivity || resolved?.activity || DEFAULT_MANUAL_ACTIVITY;
    const description = resolved?.description ?? suggestion.title;
    if (task) {
      const refusal = await this.editRefusal(null, true);
      if (refusal) return { ok: false, error: refusal };
      const jiraError = await this.validateTaskInJira(task);
      if (jiraError) return jiraError;
    }

    try {
      const { timer, entry } = this.deps.timerTracker.startSuggested({
        task,
        activity,
        description,
        sourceRef: suggestion.source === SUGGESTION_SOURCE_REVIEW ? reviewSourceRef(uid, today) : meetingSourceRef(uid, today),
      });
      dismissSuggestionKey(uid, today);
      if (task && suggestion.source === SUGGESTION_SOURCE_MEETING) {
        learnFromAccept({ uid, title: suggestion.title, isPrivate: suggestion.isPrivate, task, activity, description });
      }
      return {
        ok: true,
        data: {
          ...this.deps.timerTracker.getTimers(),
          timerId: timer.id,
          ...(entry ? { entry: this.toEntryData(entry, this.deps.sessionTracker.getDailyLog()) } : {}),
          day: this.computeSuggestions(today, body.includeFuture === true),
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private handleSuggestionDismiss(body: Record<string, unknown>): ApiResponse<SuggestionsResponse> {
    const uid = typeof body.uid === 'string' ? body.uid : '';
    const date = typeof body.date === 'string' ? body.date : '';
    if (!uid) return { ok: false, error: 'Missing uid' };
    if (!DATE_RE.test(date)) return { ok: false, error: 'Invalid date. Use YYYY-MM-DD' };
    const exists = this.deps.calendarCollector.getInstances().some(i => i.uid === uid && i.date === date)
      || (this.getLogForDate(date)?.reviewCheckouts?.some(rc => rc.task === uid) ?? false);
    if (!exists) return { ok: false, error: 'Suggestion not found for this uid and date' };
    dismissSuggestionKey(uid, date);
    return { ok: true, data: this.computeSuggestions(date, body.includeFuture === true) };
  }

  /** Manual series mute (context menu / CLI). `days` absent → forever. */
  private handleSuggestionMute(body: Record<string, unknown>): ApiResponse<SuggestionsResponse> {
    const uid = typeof body.uid === 'string' ? body.uid : '';
    const date = typeof body.date === 'string' ? body.date : '';
    if (!uid) return { ok: false, error: 'Missing uid' };
    if (!DATE_RE.test(date)) return { ok: false, error: 'Invalid date. Use YYYY-MM-DD' };
    let days: number | undefined;
    if (body.days !== undefined) {
      if (typeof body.days !== 'number' || !Number.isInteger(body.days) || body.days <= 0) {
        return { ok: false, error: 'days must be a positive integer' };
      }
      days = body.days;
    }
    const instances = this.deps.calendarCollector.getInstances();
    const instance = instances.find(i => i.uid === uid && i.date === date)
      ?? instances.find(i => i.uid === uid);
    if (!instance) return { ok: false, error: 'Meeting not found in the calendar cache' };
    muteSeries({ uid, days, title: instance.title });
    return { ok: true, data: this.computeSuggestions(date, body.includeFuture === true) };
  }

  private handleSuggestionsMuted(): ApiResponse<SuggestionsMutedResponse> {
    const instances = this.deps.calendarCollector.getInstances();
    const muted = Object.entries(loadMeetingAssociations().muted)
      .map(([uid, m]) => ({
        uid,
        mutedAt: m.mutedAt,
        until: m.until ?? null,
        title: m.title ?? instances.find(i => i.uid === uid)?.title ?? null,
      }))
      .sort((a, b) => a.mutedAt.localeCompare(b.mutedAt));
    return { ok: true, data: { muted } };
  }

  private handleSuggestionUnmute(body: Record<string, unknown>): ApiResponse<SuggestionUnmuteResponse> {
    if (body.all === true) return { ok: true, data: { uids: unmuteAllSeries() } };
    const uid = typeof body.uid === 'string' ? body.uid : '';
    if (!uid) return { ok: false, error: 'Missing uid' };
    if (!unmuteSeries(uid)) return { ok: false, error: 'Series is not muted' };
    return { ok: true, data: { uids: [uid] } };
  }

  private handleToday(): ApiResponse<TodayResponse> {
    const tracker = this.deps.sessionTracker;
    const log = tracker.getDailyLog();
    const config = this.deps.config;
    const toDetail = (s: Session): SessionDetail => this.toLiveSessionDetail(s);

    // Live view: real sessions (log order) → candidates → watching cards.
    // Totals below are computed from log.sessions only — synthetics and
    // candidates never contribute time.
    const { candidates, watching, now } = this.collectLiveExtras();
    const sessions: SessionDetail[] = [
      ...log.sessions.map(toDetail),
      ...candidates.map(toDetail),
      ...watching.map(w => buildWatchingCard(w, tracker.getDefaultSensitivity(), now)),
    ];

    const totalEffectiveMs = log.sessions.reduce(
      (sum, s) => sum + computeEffectiveDuration(s), 0,
    );

    return {
      ok: true,
      data: {
        date: log.date,
        dayType: log.dayType,
        status: log.status,
        sessions,
        manualEntries: log.manualEntries ?? [],
        totalEffectiveMs,
        signalCount: log.signals.length,
        claimedMs: computeTotalClaimedMs(log),
        dayStart: resolveUiDayStart(log),
        activeIntervals: computeActiveIntervals(log.sessions),
        downtimeMs: computeDaySummary(log.sessions).downtimeMs,
        issueSummaries: this.buildIssueSummaries(log),
        monthClosed: tracker.isMonthLocked(),
        timers: this.deps.timerTracker.getTimers(),
      },
    };
  }

  // A session of today's live log, with the tracker's live fields.
  private toLiveSessionDetail(s: Session): SessionDetail {
    return {
      ...this.toSessionSummary(s, this.deps.sessionTracker),
      closedBy: s.closedBy,
      evidence: s.evidence,
      pauseCount: s.pauses.length,
      totalPauseDurationMs: computeTotalPauseDuration(s),
    };
  }

  // Ticket summaries for the day's tasks (Logged table). Cached lookups only —
  // synchronous, never blocks the response; a background fill pulls any missing
  // ones into the cache so they surface on the next poll.
  private buildIssueSummaries(log: DailyLog): Record<string, string> {
    return this.cachedSummariesFor([
      ...(log.manualEntries ?? []).map(e => e.task),
      ...log.sessions.map(s => s.task).filter((t): t is string => !!t),
    ], true);
  }

  // refreshStale re-fetches summaries older than the TTL so renames surface —
  // day-sized key sets only; the month view stays misses-only (dozens of
  // historical keys, and the active ones refresh via the day poll anyway).
  private cachedSummariesFor(taskKeys: readonly string[], refreshStale = false): Record<string, string> {
    const keys = [...new Set(taskKeys)];
    if (keys.length === 0) return {};
    const secrets = tryLoadSecrets();
    if (secrets && isJiraConfigured(secrets)) {
      // Fire-and-forget: a floating rejection would crash the daemon (no global
      // unhandledRejection handler), so neutralize it at the boundary too.
      backfillIssueSummaries(keys, secrets, refreshStale).catch(() => {});
    }
    return loadCachedSummaries(keys);
  }

  private async handlePause(body: Record<string, unknown>): Promise<ApiResponse<PauseResponse>> {
    const tracker = this.deps.sessionTracker;
    const repo = typeof body.repo === 'string' ? body.repo : null;
    const paused: string[] = [];

    if (repo) {
      if (tracker.pauseRepoSession(repo)) {
        paused.push(repo);
      }
    } else {
      const before = tracker.getOpenSessions().filter(s => !tracker.hasOpenPause(s));
      tracker.pauseAllSessions();
      paused.push(...before.map(s => s.repo));
    }

    tracker.flush();
    // Re-run evaluator so the remaining non-paused sessions settle leadership now.
    await this.deps.forceTick();
    return { ok: true, data: { paused } };
  }

  private async handleSensitivity(body: Record<string, unknown>): Promise<ApiResponse<SensitivityResponse>> {
    const tracker = this.deps.sessionTracker;
    // { level: 'low' | 'normal' | 'patient', repo?: string, keepPause?: boolean }
    const rawLevel = typeof body.level === 'string' ? body.level : '';
    if (!isSensitivityLevel(rawLevel)) {
      return { ok: false, error: `Invalid level: ${rawLevel}. Use low|normal|patient` };
    }
    const repo = typeof body.repo === 'string' ? body.repo : undefined;

    if (repo) {
      if (!tracker.setSessionSensitivity(repo, rawLevel, body.keepPause === true)) {
        return { ok: false, error: `No session for ${repo}` };
      }
    } else {
      tracker.setDefaultSensitivity(rawLevel);
    }
    tracker.flush();
    // Re-run evaluator so the new maxTicks takes effect immediately.
    await this.deps.forceTick();

    return {
      ok: true,
      data: {
        repo: repo ?? null,
        level: rawLevel,
      },
    };
  }

  private async handleResume(body: Record<string, unknown>): Promise<ApiResponse<ResumeResponse>> {
    const tracker = this.deps.sessionTracker;
    const repo = typeof body.repo === 'string' ? body.repo : null;
    const resumed: string[] = [];

    if (repo) {
      if (tracker.resumeRepoSession(repo)) {
        resumed.push(repo);
      }
    } else {
      const before = tracker.getOpenSessions().filter(s => tracker.hasOpenPause(s));
      tracker.resumeAllSessions();
      resumed.push(...before.map(s => s.repo));
    }

    tracker.flush();
    // Re-run evaluator immediately so Superseded/IdleTimeout are re-applied
    // before the client fetches the next state snapshot.
    await this.deps.forceTick();

    return { ok: true, data: { resumed } };
  }

  private async handleSessionStop(body: Record<string, unknown>): Promise<ApiResponse<SessionStopResponse>> {
    const target = typeof body.target === 'string' ? body.target : '';
    if (!target) return { ok: false, error: 'Missing target (session index or id)' };

    const result = this.deps.sessionTracker.stopSession(target);
    if (!result.ok || !result.stopped) {
      return { ok: false, error: result.error };
    }
    // Re-run evaluator so the remaining sessions settle leadership now.
    await this.deps.forceTick();

    const s = result.stopped;
    return {
      ok: true,
      data: { id: s.id, repo: s.repo, task: s.task, effectiveDurationMs: computeEffectiveDuration(s) },
    };
  }

  private async handleSessionDelete(body: Record<string, unknown>): Promise<ApiResponse<SessionDeleteResponse>> {
    const target = typeof body.target === 'string' ? body.target : '';
    if (!target) return { ok: false, error: 'Missing target (session index or id)' };
    const parsed = this.resolveEditDate(body);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const refusal = await this.editRefusal(parsed.date);
    if (refusal) return { ok: false, error: refusal };

    if (parsed.date) {
      try {
        const { deleted, dayFileDeleted, dayWasPushed } = deleteSessionOnDate(parsed.date, target);
        return {
          ok: true,
          data: {
            id: deleted.id,
            repo: deleted.repo,
            task: deleted.task,
            effectiveDurationMs: computeEffectiveDuration(deleted),
            date: parsed.date,
            dayFileDeleted,
            dayWasPushed,
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const tracker = this.deps.sessionTracker;
    const wasPushed = tracker.getDailyLog().pushedAt !== null;
    const result = tracker.deleteSession(target);
    if (!result.ok || !result.deleted) {
      return { ok: false, error: result.error };
    }

    const s = result.deleted;
    return {
      ok: true,
      data: {
        id: s.id,
        repo: s.repo,
        task: s.task,
        effectiveDurationMs: computeEffectiveDuration(s),
        date: tracker.getDailyLog().date,
        dayFileDeleted: result.dayFileDeleted ?? false,
        dayWasPushed: wasPushed,
      },
    };
  }

  private async handleTaskDelete(body: Record<string, unknown>): Promise<ApiResponse<TaskDeleteResponse>> {
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (!task) return { ok: false, error: 'Missing task' };
    const parsed = this.resolveEditDate(body);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const refusal = await this.editRefusal(parsed.date);
    if (refusal) return { ok: false, error: refusal };

    const removedMs =(sessions: readonly Session[], entries: readonly ManualEntry[]): number =>
      sessions.reduce((sum, s) => sum + computeEffectiveDuration(s), 0)
      + entries.reduce((sum, e) => sum + e.minutes, 0) * MS_PER_MINUTE;

    if (parsed.date) {
      try {
        const { sessions, entries, dayFileDeleted, dayWasPushed } = deleteTaskOnDate(parsed.date, task);
        return {
          ok: true,
          data: {
            task, date: parsed.date,
            deletedSessions: sessions.length,
            deletedEntries: entries.length,
            removedMs: removedMs(sessions, entries),
            dayFileDeleted, dayWasPushed,
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const tracker = this.deps.sessionTracker;
    const wasPushed = tracker.getDailyLog().pushedAt !== null;
    // { includeOpen: true } — Stop & Delete: open sessions are stopped and go too.
    const includeOpen = body.includeOpen === true;
    const result = tracker.deleteTask(task, includeOpen);
    if (!result.ok || !result.sessions || !result.entries) {
      return { ok: false, error: result.error };
    }
    this.deps.timerTracker.settle();
    // Re-run evaluator so the remaining sessions settle leadership now.
    if (includeOpen) await this.deps.forceTick();
    return {
      ok: true,
      data: {
        task, date: tracker.getDailyLog().date,
        deletedSessions: result.sessions.length,
        deletedEntries: result.entries.length,
        removedMs: removedMs(result.sessions, result.entries),
        dayFileDeleted: result.dayFileDeleted ?? false,
        dayWasPushed: wasPushed,
      },
    };
  }

  // ─── Manual entries ──────────────────────────────────────────────

  /**
   * Optional past-day override for manual-entry mutations. null = operate on
   * today via the tracker; a string = disk path through day-edit. Today's
   * own date normalizes to null so the in-memory log stays authoritative.
   */
  private resolveEditDate(body: Record<string, unknown>): { date: string | null } | { error: string } {
    if (body.date === undefined || body.date === null) return { date: null };
    const date = typeof body.date === 'string' ? body.date : '';
    if (!DATE_RE.test(date)) return { error: 'Invalid date. Use YYYY-MM-DD' };
    const today = this.deps.getCurrentDate();
    if (date > today) return { error: `Cannot log on a future date (${date} > ${today})` };
    return { date: date === today ? null : date };
  }

  /** A day in a month closed in Tempo is never edited. null = today. */
  private async editRefusal(date: string | null, addsRecord = false): Promise<string | null> {
    const today = this.deps.getCurrentDate();
    return dayEditRefusal(date ?? today, today, tryLoadSecrets(), this.deps.config, addsRecord);
  }

  private toEntryData(entry: ManualEntry, log: DailyLog): ManualEntryResponse {
    return {
      id: entry.id,
      task: entry.task,
      minutes: entry.minutes,
      description: entry.description,
      activity: entry.activity,
      ...(isAddedEntry(entry) ? { added: true as const } : {}),
      date: log.date,
      totalManualMinutes: Math.round(computeTotalManualEntryMs(log) / MS_PER_MINUTE),
    };
  }

  private toEntryResponse(entry: ManualEntry, log: DailyLog): ApiResponse<ManualEntryResponse> {
    return { ok: true, data: this.toEntryData(entry, log) };
  }

  private async handleAddManualEntry(body: Record<string, unknown>): Promise<ApiResponse<ManualEntryResponse>> {
    const tracker = this.deps.sessionTracker;
    const minutes = typeof body.minutes === 'number' ? body.minutes : NaN;
    const task = typeof body.task === 'string' ? body.task : '';
    const description = typeof body.description === 'string' ? body.description : '';
    const activity = typeof body.activity === 'string' && body.activity.trim()
      ? body.activity
      : DEFAULT_MANUAL_ACTIVITY;
    const parsed = this.resolveEditDate(body);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    // Bare Development pours into the ticket's manual added record — a change
    // to what exists, not a new record.
    const refusal = await this.editRefusal(parsed.date, !isBareDevelopment(activity.trim(), description.trim()));
    if (refusal) return { ok: false, error: refusal };
    const pastDate = parsed.date;

    if (!task) return { ok: false, error: 'Missing task' };
    // Description validated in core against the activity rule (required
    // for everything but Development; a bare Development add lands on the
    // ticket's manual added record).
    const jiraError = await this.validateTaskInJira(task);
    if (jiraError) return jiraError;

    if (pastDate) {
      try {
        const { entry, log } = addEntryOnDate(pastDate, { task, minutes, description, activity }, this.deps.config);
        return this.toEntryResponse(entry, log);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const result = tracker.addManualEntry({ task, minutes, description, activity });
    if (!result.ok || !result.entry) return { ok: false, error: result.error };
    tracker.flush();
    return this.toEntryResponse(result.entry, tracker.getDailyLog());
  }

  private async handleUpdateManualEntry(body: Record<string, unknown>): Promise<ApiResponse<ManualEntryResponse>> {
    const target = typeof body.target === 'string' ? body.target
      : (typeof body.id === 'string' ? body.id : '');
    if (!target) return { ok: false, error: 'Missing target (manual entry #index or id)' };
    const parsed = this.resolveEditDate(body);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const refusal = await this.editRefusal(parsed.date);
    if (refusal) return { ok: false, error: refusal };

    const patch:{ minutes?: number; description?: string; activity?: string } = {};
    if (typeof body.minutes === 'number') patch.minutes = body.minutes;
    if (typeof body.description === 'string') patch.description = body.description;
    if (typeof body.activity === 'string') patch.activity = body.activity;

    if (parsed.date) {
      try {
        const { entry, absorbed, log } = editEntryOnDate(parsed.date, target, patch, this.deps.config);
        if (absorbed) recordEntryDeletion(parsed.date, absorbed.task, absorbed.id);
        this.relearnFromEditedEntry(entry);
        return this.toEntryResponse(entry, log);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const tracker = this.deps.sessionTracker;
    const found = resolveManualEntryTarget(tracker.getDailyLog(), target);
    if (!found) return { ok: false, error: `Manual entry not found: ${target}` };
    const result = tracker.editManualEntry(found.id, patch);
    if (!result.ok || !result.edit) return { ok: false, error: result.error };
    tracker.flush();

    const log = tracker.getDailyLog();
    const { entry, absorbed } = result.edit;
    if (absorbed) recordEntryDeletion(log.date, absorbed.task, absorbed.id);
    this.relearnFromEditedEntry(entry);
    return this.toEntryResponse(entry, log);
  }

  /**
   * Set a ticket's manual added total (0 removes the record). The record
   * never owns a Tempo worklog — it rides the task aggregate — so a removal
   * needs no tombstone.
   */
  private async handleSetManualAdded(body: Record<string, unknown>): Promise<ApiResponse<ManualAddedResponse>> {
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (!task) return { ok: false, error: 'Missing task' };
    const minutes = typeof body.minutes === 'number' ? body.minutes : NaN;
    const parsed = this.resolveEditDate(body);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const refusal = await this.editRefusal(parsed.date);
    if (refusal) return { ok: false, error: refusal };

    const tracker = this.deps.sessionTracker;
    // A ticket already on the day came from git or passed the gate earlier.
    const dayLog = parsed.date ? readDailyLog(parsed.date) : tracker.getDailyLog();
    const known = !!dayLog && (dayLog.sessions.some(s => s.task === task)
      || (dayLog.manualEntries ?? []).some(e => e.task === task));
    if (!known && minutes > 0) {
      const jiraError = await this.validateTaskInJira(task);
      if (jiraError) return jiraError;
    }

    const toData = (entry: ManualEntry | null, log: DailyLog, dayFileDeleted?: boolean): ManualAddedResponse => ({
      task,
      minutes: entry?.minutes ?? 0,
      entryId: entry?.id ?? null,
      date: log.date,
      totalManualMinutes: dayFileDeleted ? 0 : Math.round(computeTotalManualEntryMs(log) / MS_PER_MINUTE),
      ...(dayFileDeleted ? { dayFileDeleted } : {}),
    });

    if (parsed.date) {
      try {
        const { entry, log, dayFileDeleted } = setAddedOnDate(parsed.date, task, minutes, this.deps.config);
        return { ok: true, data: toData(entry, log, dayFileDeleted) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const result = tracker.setAddedMinutes(task, minutes);
    if (!result.ok) return { ok: false, error: result.error };
    tracker.flush();
    this.deps.timerTracker.settle();
    return { ok: true, data: toData(result.entry ?? null, tracker.getDailyLog()) };
  }

  /** Editing an accepted meeting re-learns its association (activity always,
   *  description by the deviation rule). The instance may already be pruned
   *  from the cache — then the stored description stays untouched. */
  private relearnFromEditedEntry(entry: ManualEntry): void {
    const ref = entry.sourceRef ? parseMeetingSourceRef(entry.sourceRef) : null;
    if (!ref) return;
    const instance = this.deps.calendarCollector.getInstances().find(i => i.uid === ref.uid && i.date === ref.date);
    learnFromEdit({
      uid: ref.uid,
      task: entry.task,
      activity: entry.activity,
      description: entry.description,
      title: instance ? instance.title : null,
      isPrivate: instance?.isPrivate === true,
    });
  }

  /** A timer grown from a meeting got its ticket — that is the meeting's Log:
   *  the series learns the ticket, the activity and the description. */
  private learnFromBoundMeeting(entry: ManualEntry): void {
    const ref = entry.sourceRef ? parseMeetingSourceRef(entry.sourceRef) : null;
    if (!ref) return;
    const instance = this.deps.calendarCollector.getInstances().find(i => i.uid === ref.uid && i.date === ref.date);
    if (!instance) {
      this.relearnFromEditedEntry(entry);
      return;
    }
    learnFromAccept({
      uid: ref.uid, title: instance.title, isPrivate: instance.isPrivate === true,
      task: entry.task, activity: entry.activity, description: entry.description,
    });
  }

  private async handleDeleteManualEntry(body: Record<string, unknown>): Promise<ApiResponse<ManualEntryDeleteResponse>> {
    const target = typeof body.target === 'string' ? body.target
      : (typeof body.id === 'string' ? body.id : '');
    if (!target) return { ok: false, error: 'Missing target (manual entry #index or id)' };
    const parsed = this.resolveEditDate(body);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const refusal = await this.editRefusal(parsed.date);
    if (refusal) return { ok: false, error: refusal };

    if (parsed.date) {
      try {
        const { deleted, log, dayFileDeleted } = deleteEntryOnDate(parsed.date, target);
        recordEntryDeletion(parsed.date, deleted.task, deleted.id);
        return {
          ok: true,
          data: {
            id: deleted.id,
            task: deleted.task,
            minutes: deleted.minutes,
            date: parsed.date,
            totalManualMinutes: dayFileDeleted ? 0 : Math.round(computeTotalManualEntryMs(log) / MS_PER_MINUTE),
            dayFileDeleted,
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const tracker = this.deps.sessionTracker;
    const found = resolveManualEntryTarget(tracker.getDailyLog(), target);
    if (!found) return { ok: false, error: `Manual entry not found: ${target}` };
    const result = tracker.deleteManualEntry(found.id);
    if (!result.ok || !result.deleted) return { ok: false, error: result.error };
    tracker.flush();
    this.deps.timerTracker.settle();
    recordEntryDeletion(tracker.getDailyLog().date, result.deleted.task, result.deleted.id);

    return {
      ok: true,
      data: {
        id: result.deleted.id,
        task: result.deleted.task,
        minutes: result.deleted.minutes,
        date: tracker.getDailyLog().date,
        totalManualMinutes: Math.round(computeTotalManualEntryMs(tracker.getDailyLog()) / MS_PER_MINUTE),
      },
    };
  }

  // ─── Manual timers ────────────────────────────────────────────────

  private handleTimers(): ApiResponse<TimersResponse> {
    return { ok: true, data: this.deps.timerTracker.getTimers() };
  }

  /**
   * POST /api/timer/<action> — mirrors the CLI `workday timer <action>`.
   * Every action answers with the day's timers after it. A timer is named
   * by id (or #N, its place in the day's order), an entry by id or #N.
   */
  private async handleTimerAction(action: string, body: Record<string, unknown>): Promise<ApiResponse<TimerActionResponse>> {
    const timers = this.deps.timerTracker;
    const text = (key: string): string => (typeof body[key] === 'string' ? (body[key] as string).trim() : '');
    const answer = (timerId: string | null, extra: Partial<TimerActionResponse> = {}): ApiResponse<TimerActionResponse> =>
      ({ ok: true, data: { ...timers.getTimers(), timerId, ...extra } });
    const log = (): DailyLog => this.deps.sessionTracker.getDailyLog();

    try {
      switch (action) {
        case 'new':
          return answer(timers.create(text('description')).id);

        case 'start': {
          const entry = text('entry');
          if (entry) return answer(timers.startOnEntry(entry).id);
          if (!text('id')) return { ok: false, error: 'Missing id (timer) or entry (manual entry)' };
          return answer(timers.start(text('id')).id);
        }

        case 'pause':
          return answer(timers.pause(text('id') || undefined).id);

        case 'describe': {
          if (!text('id')) return { ok: false, error: 'Missing id' };
          // A timer with a ticket has no text of its own: this edits its entry.
          if (timers.entryIdOf(text('id')) !== null) {
            const refusal = await this.editRefusal(null);
            if (refusal) return { ok: false, error: refusal };
          }
          const { timer, entry, absorbed } = timers.describe(text('id'), text('description'));
          if (!entry) return answer(timer.id);
          if (absorbed) recordEntryDeletion(log().date, absorbed.task, absorbed.id);
          this.relearnFromEditedEntry(entry);
          return answer(timer.id, { entry: this.toEntryData(entry, log()) });
        }

        case 'bind': {
          if (!text('id')) return { ok: false, error: 'Missing id' };
          const task = text('task');
          if (!task) return { ok: false, error: 'Missing task' };
          const activity = text('activity') || DEFAULT_MANUAL_ACTIVITY;
          const description = text('description');
          const refusal = await this.editRefusal(null, !isBareDevelopment(activity, description));
          if (refusal) return { ok: false, error: refusal };
          const jiraError = await this.validateTaskInJira(task);
          if (jiraError) return jiraError;
          const { entry, timer } = timers.bind(text('id'), {
            task, activity, description,
            ...(typeof body.minutes === 'number' ? { minutes: body.minutes } : {}),
          });
          this.learnFromBoundMeeting(entry);
          return answer(timer.id, { entry: this.toEntryData(entry, log()) });
        }

        case 'remove': {
          if (!text('entry')) return { ok: false, error: 'Missing entry (manual entry #index or id)' };
          const refusal = await this.editRefusal(null);
          if (refusal) return { ok: false, error: refusal };
          const { entry, removedMinutes } = timers.remove(text('entry'));
          return answer(null, { entry: this.toEntryData(entry, log()), removedMinutes });
        }

        case 'delete': {
          if (!text('id')) return { ok: false, error: 'Missing id' };
          // A timer with a ticket takes its time out of the entry — an edit of the day.
          if (timers.entryIdOf(text('id')) !== null) {
            const refusal = await this.editRefusal(null);
            if (refusal) return { ok: false, error: refusal };
          }
          const { entry, removedMinutes, deletedEntry } = timers.delete(text('id'));
          if (deletedEntry) recordEntryDeletion(log().date, deletedEntry.task, deletedEntry.id);
          return answer(null, entry ? { entry: this.toEntryData(entry, log()), removedMinutes } : {});
        }

        case 'cancel':
          if (!text('id')) return { ok: false, error: 'Missing id' };
          timers.cancel(text('id'));
          return answer(null);

        case 'hide':
          if (!text('id')) return { ok: false, error: 'Missing id' };
          return answer(timers.hide(text('id')).id);

        default:
          return { ok: false, error: `Unknown timer action: ${action}` };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Favorites (manual-entry templates) ───────────────────────────

  private handleGetFavorites(): ApiResponse<FavoritesResponse> {
    try {
      return { ok: true, data: { favorites: loadFavorites() } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleAddFavorite(body: Record<string, unknown>): Promise<ApiResponse<FavoriteAddResponse>> {
    const name = typeof body.name === 'string' ? body.name : '';
    const task = typeof body.task === 'string' ? body.task : '';
    const minutes = typeof body.minutes === 'number' ? body.minutes : NaN;
    const activity = typeof body.activity === 'string' && body.activity.trim()
      ? body.activity
      : DEFAULT_MANUAL_ACTIVITY;

    try {
      const favorites = loadFavorites();
      const added = addFavorite(favorites, { name, task, minutes, activity });
      const jiraError = await this.validateTaskInJira(added.task);
      if (jiraError) return jiraError;
      saveFavorites(favorites);
      return { ok: true, data: { added, favorites } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Jira search & validation ─────────────────────────────────────

  private async handleJiraSearch(query: string): Promise<ApiResponse<JiraSearchResponse>> {
    const trimmed = query.trim();
    if (trimmed.length < JIRA_SEARCH_MIN_QUERY_LENGTH) {
      return { ok: true, data: { hits: [] } };
    }

    const secrets = tryLoadSecrets();
    if (!secrets || !isJiraConfigured(secrets)) {
      return {
        ok: false,
        error: 'Jira API is not configured — set the token in Settings',
        errorCode: ApiErrorCode.JiraNotConfigured,
      };
    }

    try {
      const hits = await searchIssues(trimmed, secrets, this.deps.config.search.projectKeys);
      return { ok: true, data: { hits } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleJiraInProgress(): Promise<ApiResponse<JiraSearchResponse>> {
    const secrets = tryLoadSecrets();
    if (!secrets || !isJiraConfigured(secrets)) {
      return {
        ok: false,
        error: 'Jira API is not configured — set the token in Settings',
        errorCode: ApiErrorCode.JiraNotConfigured,
      };
    }

    try {
      return { ok: true, data: { hits: await fetchInProgressIssues(secrets) } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Cached project catalog + current selection — no network.
  private handleGetJiraProjects(): ApiResponse<JiraProjectsResponse> {
    const s = this.deps.config.search;
    return { ok: true, data: { projects: s.knownProjects.map(p => ({ ...p })), selected: [...s.projectKeys] } };
  }

  // Refresh the catalog from Jira, persist it into config.search.knownProjects.
  private async handleRefreshJiraProjects(): Promise<ApiResponse<JiraProjectsResponse>> {
    const secrets = tryLoadSecrets();
    if (!secrets || !isJiraConfigured(secrets)) {
      return {
        ok: false,
        error: 'Jira API is not configured — set the token in Settings',
        errorCode: ApiErrorCode.JiraNotConfigured,
      };
    }
    try {
      const projects = await fetchProjects(secrets);
      const patch = { search: { ...this.deps.config.search, knownProjects: projects } };
      const merged = buildPatchedConfig(this.deps.config, patch);
      await this.deps.applyConfigUpdate(patch);
      writeConfig(merged);
      return { ok: true, data: { projects, selected: [...this.deps.config.search.projectKeys] } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Existence gate for user-picked tasks. Returns the error response to send,
   * or null when logging may proceed: issue found, Jira not configured, or
   * Jira unreachable (offline must not block logging — push re-validates).
   */
  private async validateTaskInJira(task: string): Promise<ApiResponse<never> | null> {
    const secrets = tryLoadSecrets();
    if (!secrets || !isJiraConfigured(secrets)) return null;
    try {
      const issue = await checkIssueExists(task, secrets);
      if (!issue) {
        return {
          ok: false,
          error: `${task} not found in Jira`,
          errorCode: ApiErrorCode.JiraNotFound,
        };
      }
    } catch { /* unreachable/5xx — soft-pass */ }
    return null;
  }

  private handleRemoveFavorite(body: Record<string, unknown>): ApiResponse<FavoriteRemoveResponse> {
    const target = typeof body.target === 'string' ? body.target
      : (typeof body.id === 'string' ? body.id : '');
    if (!target) return { ok: false, error: 'Missing target (favorite #index or id)' };

    try {
      const favorites = loadFavorites();
      const removed = removeFavorite(favorites, target);
      saveFavorites(favorites);
      return { ok: true, data: { removed, favorites } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleActivityTypes(): Promise<ApiResponse<ActivityTypesResponse>> {
    try {
      const secrets = loadSecrets();
      const data = await resolveActivityTypes(secrets);
      return { ok: true, data: this.withActivityScope(data) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Force-refetch the _Activity_ catalog from Tempo (mirror of the Jira
  // projects refresh). A silent fallback would masquerade as a refresh, so a
  // missing token / failed fetch is an explicit error here.
  private async handleRefreshActivityTypes(): Promise<ApiResponse<ActivityTypesResponse>> {
    const secrets = tryLoadSecrets();
    if (!secrets || !secrets.Tempo_Token || secrets.Tempo_Token.trim().length === 0) {
      return { ok: false, error: 'Tempo API is not configured — set the token in Settings' };
    }
    try {
      const data = await resolveActivityTypes(secrets, true);
      if (!data.fromCache) {
        return { ok: false, error: 'Could not fetch activity types from Tempo — check the token' };
      }
      return { ok: true, data: this.withActivityScope(data) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private withActivityScope(data: ActivityTypesResponse): ActivityTypesResponse {
    return { ...data, allowed: [...this.deps.config.activities.values] };
  }

  // ─── Setup (first-run wizard) ────────────────────────────────────

  private handleGetSetup(): ApiResponse<SetupResponse> {
    const s = tryLoadSecrets();
    const jiraBaseUrl = s?.Jira_BaseUrl?.trim() ?? '';
    const keys = this.deps.config.tracking.projectKeys;
    let tempoTokenUrl: string | null = null;
    if (jiraBaseUrl) {
      try {
        tempoTokenUrl = new URL(TEMPO_TOKEN_SETTINGS_PATH, jiraBaseUrl).toString();
      } catch { /* malformed base URL — link stays null */ }
    }

    return {
      ok: true,
      data: {
        configured: {
          jira: !!s && isJiraConfigured(s),
          tempo: !!s?.Tempo_Token?.trim(),
          calendar: !!s?.Calendar_IcsUrl?.trim(),
          repos: this.deps.config.repos.length > 0,
          tracking: keys.length > 0 && !(keys.length === 1 && keys[0] === 'PROJ'),
        },
        jiraBaseUrl,
        jiraEmail: s?.Jira_Email?.trim() ?? '',
        links: {
          jiraToken: JIRA_TOKEN_SETTINGS_URL,
          tempoToken: tempoTokenUrl,
          calendarSettings: OUTLOOK_SHARED_CALENDARS_URL,
        },
      },
    };
  }

  private async handleSetupValidate(body: Record<string, unknown>): Promise<ApiResponse<SetupValidateResponse>> {
    const request = body as SetupValidateRequest;
    const result: { jira?: SetupProbeResult; tempo?: SetupProbeResult } = {};

    if (request.jira) {
      const probe: Secrets = {
        Jira_BaseUrl: request.jira.baseUrl?.trim() ?? '',
        Jira_Email: request.jira.email?.trim() ?? '',
        Jira_Token: request.jira.token?.trim() ?? '',
        Tempo_Token: '',
      };
      if (!isJiraConfigured(probe)) {
        result.jira = { ok: false, error: 'Base URL, email and token are all required' };
      } else {
        try {
          const me = await fetchMyself(probe);
          result.jira = { ok: true, ...(me.displayName ? { displayName: me.displayName } : {}) };
        } catch (err) {
          result.jira = { ok: false, error: describeProbeError(err, 'Jira') };
        }
      }
    }

    if (request.tempo) {
      const token = request.tempo.token?.trim() ?? '';
      if (!token) {
        result.tempo = { ok: false, error: 'Token is required' };
      } else {
        try {
          await new TempoClient(token).getWorkAttributes();
          result.tempo = { ok: true };
        } catch (err) {
          result.tempo = { ok: false, error: describeProbeError(err, 'Tempo') };
        }
      }
    }

    return { ok: true, data: result };
  }

  // ─── Settings ────────────────────────────────────────────────────

  private handleGetSettings(): ApiResponse<SettingsResponse> {
    const c = this.deps.config;
    let jiraConfigured = false;
    let tempoConfigured = false;
    let calendarConfigured = false;
    try {
      const s = loadSecrets();
      jiraConfigured = !!s.Jira_Token && s.Jira_Token.trim().length > 0;
      tempoConfigured = !!s.Tempo_Token && s.Tempo_Token.trim().length > 0;
      calendarConfigured = !!s.Calendar_IcsUrl && s.Calendar_IcsUrl.trim().length > 0;
    } catch { /* secrets missing → all false */ }

    return {
      ok: true,
      data: {
        config: {
          repos: [...c.repos],
          boundaryHour: c.boundaryHour,
          timezone: c.timezone,
          tracking: {
            projectKeys: [...c.tracking.projectKeys],
            branchOwners: [...c.tracking.branchOwners],
          },
          sensitivity: {
            default: c.sensitivity.default,
          },
          search: {
            projectKeys: [...c.search.projectKeys],
            knownProjects: c.search.knownProjects.map(p => ({ ...p })),
          },
          activities: { values: [...c.activities.values] },
          calendar: { enabled: c.calendar.enabled, hidePrivate: c.calendar.hidePrivate },
          browser: c.browser ?? null,
          timer: { desktopWidget: c.timer.desktopWidget, suggested: { ...c.timer.suggested } },
          report: { roundingMinutes: c.report.roundingMinutes },
        },
        secretsMeta: { jiraConfigured, tempoConfigured, calendarConfigured },
        daemonVersion: this.deps.getVersion(),
      },
    };
  }

  private async handlePostSettings(body: Record<string, unknown>): Promise<ApiResponse<SettingsResponse>> {
    const patch = body as {
      config?: Partial<AppConfig>;
      secrets?: {
        jiraEmail?: string; jiraBaseUrl?: string;
        jiraToken?: string; tempoToken?: string; calendarIcsUrl?: string;
      };
    };

    if (patch.config) {
      const forbidden = ['apiPort', 'session', 'workDays', 'holidays', 'genericBranches'];
      for (const f of forbidden) {
        if (f in patch.config) {
          return { ok: false, error: `Field "${f}" cannot be changed via API` };
        }
      }
      try {
        const merged = buildPatchedConfig(this.deps.config, patch.config);
        await this.deps.applyConfigUpdate(patch.config);
        writeConfig(merged);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (patch.secrets) {
      try {
        let current: Secrets;
        try { current = loadSecrets(); }
        catch {
          current = { Jira_Email: '', Jira_BaseUrl: '', Jira_Token: '', Tempo_Token: '' };
        }
        const next: Secrets = {
          ...current,
          ...(patch.secrets.jiraEmail !== undefined ? { Jira_Email: patch.secrets.jiraEmail } : {}),
          ...(patch.secrets.jiraBaseUrl !== undefined ? { Jira_BaseUrl: patch.secrets.jiraBaseUrl } : {}),
          ...(patch.secrets.jiraToken !== undefined ? { Jira_Token: patch.secrets.jiraToken } : {}),
          ...(patch.secrets.tempoToken !== undefined ? { Tempo_Token: patch.secrets.tempoToken } : {}),
          ...(patch.secrets.calendarIcsUrl !== undefined ? { Calendar_IcsUrl: patch.secrets.calendarIcsUrl } : {}),
        };
        writeSecrets(next);
        // Jira/Tempo handlers re-read secrets per request, but the calendar
        // collector holds the daemon's startup copy — reload it so a new ICS
        // URL takes effect without a restart, and fetch right away.
        this.deps.onSecretsUpdated();
        if (patch.secrets.calendarIcsUrl !== undefined && this.deps.calendarCollector.isConfigured()) {
          void this.deps.calendarCollector.refresh().catch(() => {});
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    await this.deps.forceTick();
    return this.handleGetSettings();
  }

  private async handleBrowsers(): Promise<ApiResponse<BrowsersResponse>> {
    return { ok: true, data: { browsers: await listInstalledBrowsers() } };
  }

  private handleOpenUrl(body: Record<string, unknown>): ApiResponse<OpenUrlResponse> {
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    let parsed: URL;
    try { parsed = new URL(url); } catch { return { ok: false, error: 'Invalid url' }; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'Only http(s) links can be opened' };
    }
    const browser = this.deps.config.browser ?? null;
    if (browser && !existsSync(browser)) {
      // Stale config (browser uninstalled/moved) — the tray falls back to
      // its own default-browser open on this error.
      return { ok: false, error: `Configured browser not found: ${browser}` };
    }
    openUrlInBrowser(url, browser);
    return { ok: true, data: { opened: true, browser } };
  }

  private async handleAddRepo(body: Record<string, unknown>): Promise<ApiResponse<AddRepoResponse>> {
    const path = typeof body.path === 'string' ? body.path.trim() : '';
    if (!path) return { ok: false, error: 'Missing path' };
    if (!isAbsolute(path)) return { ok: false, error: 'Path must be absolute' };
    if (!existsSync(path)) return { ok: false, error: `Directory not found: ${path}` };
    if (!existsSync(join(path, '.git'))) return { ok: false, error: `Not a git repository: ${path}` };
    if (this.deps.config.repos.includes(path)) return { ok: false, error: 'Already added' };

    const r = await this.deps.addRepo(path);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, data: { repos: [...this.deps.config.repos] } };
  }

  private async handleResolveRepos(body: Record<string, unknown>): Promise<ApiResponse<ResolveReposResponse>> {
    const paths = Array.isArray(body.paths)
      ? body.paths.filter((p): p is string => typeof p === 'string').map(p => p.trim()).filter(p => p !== '')
      : [];
    if (paths.length === 0) return { ok: false, error: 'Missing paths' };
    const relative = paths.find(p => !isAbsolute(p));
    if (relative) return { ok: false, error: `Path must be absolute: ${relative}` };

    const known = new Set(this.deps.config.repos.map(repoPathKey));
    const repos: string[] = [];
    let alreadyAdded = 0;
    let scanned = false;
    let truncated = false;

    const take = (repoPath: string): void => {
      const key = repoPathKey(repoPath);
      if (known.has(key)) { alreadyAdded++; return; }
      known.add(key);
      repos.push(repoPath);
    };

    for (const path of paths) {
      if (await isGitRepo(path)) { take(path); continue; }
      scanned = true;
      const found = await scanForRepos(path);
      truncated = truncated || found.truncated;
      found.repos.forEach(take);
    }

    return { ok: true, data: { repos, alreadyAdded, scanned, truncated } };
  }

  private async handleRemoveRepo(body: Record<string, unknown>): Promise<ApiResponse<AddRepoResponse>> {
    const path = typeof body.path === 'string' ? body.path : '';
    if (!path) return { ok: false, error: 'Missing path' };
    const r = await this.deps.removeRepo(path);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, data: { repos: [...this.deps.config.repos] } };
  }

  private handleDay(date: string | null): ApiResponse<TodayResponse> {
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { ok: false, error: 'Missing or invalid date. Use ?date=YYYY-MM-DD' };
    }

    const config = this.deps.config;

    // If requesting today, delegate to handleToday
    const today = computeWorkingDate(Date.now(), config.boundaryHour, config.timezone);
    if (date === today) {
      return this.handleToday();
    }

    // Read past day from disk
    const log = readDailyLog(date);
    if (!log) {
      return { ok: false, error: `No data for ${date}` };
    }

    const sessions: SessionDetail[] = log.sessions.map(toStoredSessionDetail);

    const totalEffectiveMs = log.sessions.reduce(
      (sum, s) => sum + computeEffectiveDuration(s), 0,
    );

    return {
      ok: true,
      data: {
        date: log.date,
        dayType: log.dayType,
        status: log.status,
        sessions,
        manualEntries: log.manualEntries ?? [],
        totalEffectiveMs,
        signalCount: log.signals.length,
        claimedMs: computeTotalClaimedMs(log),
        dayStart: resolveUiDayStart(log),
        activeIntervals: computeActiveIntervals(log.sessions),
        downtimeMs: computeDaySummary(log.sessions).downtimeMs,
        issueSummaries: this.buildIssueSummaries(log),
      },
    };
  }

  private handleDays(): ApiResponse<DaysResponse> {
    return { ok: true, data: { dates: listAvailableDates() } };
  }

  // ─── Month view (timesheets tab) ──────────────────────────────────

  /** ?year&month with both defaulting to the current working month. */
  private resolveYearMonth(url: URL): { year: number; month: number } | { error: string } {
    const today = this.deps.getCurrentDate();
    const yearStr = url.searchParams.get('year');
    const monthStr = url.searchParams.get('month');
    const year = yearStr ? Number(yearStr) : Number(today.slice(0, 4));
    const month = monthStr ? Number(monthStr) : Number(today.slice(5, 7));
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { error: `Invalid year: ${yearStr}` };
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return { error: `Invalid month: ${monthStr}` };
    }
    return { year, month };
  }

  private handleMonth(url: URL): ApiResponse<MonthResponse> {
    const parsed = this.resolveYearMonth(url);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const { year, month } = parsed;

    // Today's log lives in memory — flush so the disk aggregate sees it.
    const today = this.deps.getCurrentDate();
    const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
    const tracker = this.deps.sessionTracker;
    const holdsToday = today.startsWith(monthPrefix);
    if (holdsToday) tracker.flush();
    // A live timer keeps today's minutes moving, like an open session.
    const tracking = holdsToday && (tracker.getOpenSessions().length > 0 || this.deps.timerTracker.hasLiveTimer());
    const built = buildMonthResponse(year, month, this.deps.config, { trackingDate: tracking ? today : null });
    // Today's card is a live snapshot: sessions with the tracker's fields.
    const data = holdsToday
      ? { ...built, days: built.days.map(d => d.date === today
        ? { ...d, sessions: tracker.getDailyLog().sessions.map(s => this.toLiveSessionDetail(s)) }
        : d) }
      : built;
    // Ticket names for the drawer rows — real issue keys only (foreign lines
    // can carry an "issue #123" placeholder when the key isn't cached yet).
    const keys = [
      ...data.days.flatMap(d => d.tasks.map(t => t.task)),
      ...data.days.flatMap(d => d.conflicts.map(c => c.tempo?.task ?? '')),
    ].filter(t => /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(t));
    return { ok: true, data: { ...data, issueSummaries: this.cachedSummariesFor(keys) } };
  }

  // ─── Notifications ────────────────────────────────────────────────

  private handleNotifications(): ApiResponse<NotificationsResponse> {
    return { ok: true, data: { notifications: this.deps.notificationCenter.getActive() } };
  }

  private handleNotificationAck(body: Record<string, unknown>): ApiResponse<NotificationAckResponse> {
    const id = typeof body.id === 'string' ? body.id : '';
    const action = typeof body.action === 'string' ? body.action : '';
    if (!id || !isAckAction(action)) {
      return { ok: false, error: 'Expected { id, action: "shown" | "opened" | "hidden" }' };
    }
    const result = this.deps.notificationCenter.ack(id, action);
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, data: { id, status: result.status! } };
  }

  private handleNotificationTest(body: Record<string, unknown>): ApiResponse<NotificationTestResponse> {
    const raw = typeof body.minutes === 'number' ? body.minutes : TEST_NOTIFICATION_DEFAULT_MINUTES;
    if (!Number.isInteger(raw) || raw < 1 || raw > TEST_NOTIFICATION_MAX_MINUTES) {
      return { ok: false, error: `minutes must be an integer 1-${TEST_NOTIFICATION_MAX_MINUTES}` };
    }
    return { ok: true, data: { notification: this.deps.notificationCenter.injectTest(raw) } };
  }

  // ─── Push to Tempo ────────────────────────────────────────────────

  private async handlePush(body: Record<string, unknown>): Promise<ApiResponse<PushResponse>> {
    const config = this.deps.config;
    const from = typeof body.from === 'string' ? body.from : getDefaultFromDate(config);
    const to = typeof body.to === 'string' ? body.to : getDefaultToDate(config);
    const dryRun = body.dryRun === true;
    const force = body.force === true;
    // Stop tracking & push: today's open sessions close once the read has
    // passed the gates, and the push carries today whole.
    const stopTracking = body.stopTracking === true;
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
      return { ok: false, error: 'Invalid from/to. Use YYYY-MM-DD' };
    }
    if (from > to) return { ok: false, error: `from ${from} is after to ${to}` };

    const secrets = tryLoadSecrets();
    if (!secrets || !secrets.Tempo_Token?.trim() || !isJiraConfigured(secrets)) {
      return { ok: false, error: 'Jira/Tempo tokens are not configured — set them in Settings' };
    }

    // Report reads from disk — make sure today's live log is there.
    const tracker = this.deps.sessionTracker;
    tracker.flush();
    try {
      const response = await runPush({
        from, to, commit: !dryRun, config, secrets, force,
        today: this.deps.getCurrentDate(),
        live: this.liveToday(),
        ...(stopTracking ? {
          stopTracking: async (): Promise<void> => {
            tracker.closeAllSessions(ClosedBy.ManualStop);
            this.deps.timerTracker.pauseAll();
            tracker.flush();
            await this.deps.forceTick();
          },
        } : {}),
      });

      // markDaysPushed sealed today's file behind the in-memory log — re-sync
      // so the next flush doesn't revert the day to draft.
      const today = this.deps.getCurrentDate();
      if (!dryRun && from <= today && today <= to) {
        const disk = readDailyLog(today);
        if (disk?.pushedAt && disk.status === DayStatus.Pushed) {
          this.deps.sessionTracker.markPushed(disk.pushedAt);
        }
      }
      if (!dryRun && !response.blockedByAdoption && !response.blockedByConflicts) this.deps.onPushed?.(from, to);
      return { ok: true, data: response };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Tempo snapshot sync (mirror pull) ────────────────────────────

  /**
   * Read the month from Tempo and sync the mirror with it — mirrors the CLI
   * `tempo-sync`. Body: {year?, month?}, both default to the current working
   * month. Read-only against Tempo; locally it adopts, fast-forwards and
   * restores ownership. A month that is not OPEN in Tempo is skipped.
   */
  private async handleTempoSync(body: Record<string, unknown>): Promise<ApiResponse<TempoSyncResponse>> {
    const today = this.deps.getCurrentDate();
    const year = typeof body.year === 'number' ? body.year : Number(today.slice(0, 4));
    const month = typeof body.month === 'number' ? body.month : Number(today.slice(5, 7));
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { ok: false, error: `Invalid year: ${body.year}` };
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return { ok: false, error: `Invalid month: ${body.month}` };
    }

    const secrets = tryLoadSecrets();
    if (!secrets || !secrets.Tempo_Token?.trim() || !isJiraConfigured(secrets)) {
      return { ok: false, error: 'Jira/Tempo tokens are not configured — set them in Settings' };
    }

    // The report reads today from disk — flush the live log first.
    const tracker = this.deps.sessionTracker;
    tracker.flush();
    try {
      const data = await syncTempoMonth(year, month, secrets, {
        config: this.deps.config,
        today,
        live: this.liveToday(),
      });
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * One manual-entry conflict, one side — mirrors the CLI `tempo-resolve`.
   * Body: {date, entryId, side: 'mine' | 'tempo'}. Acts on the cached
   * snapshot; a month that is not OPEN in Tempo is refused.
   */
  private async handleTempoResolve(body: Record<string, unknown>): Promise<ApiResponse<TempoResolveResponse>> {
    const date = typeof body.date === 'string' ? body.date : '';
    const entryId = typeof body.entryId === 'string' ? body.entryId : '';
    const side = body.side === ResolveSide.Mine || body.side === ResolveSide.Tempo ? body.side : null;
    if (!DATE_RE.test(date) || !entryId || !side) {
      return { ok: false, error: 'Expected { date: YYYY-MM-DD, entryId, side: "mine" | "tempo" }' };
    }
    this.deps.sessionTracker.flush();
    try {
      const data = await resolveConflict(date, entryId, side, tryLoadSecrets(), {
        config: this.deps.config,
        today: this.deps.getCurrentDate(),
        live: this.liveToday(),
      });
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Today's log belongs to the tracker: Tempo-sync writes go through it.
  private liveToday(): LiveToday {
    const tracker = this.deps.sessionTracker;
    return {
      addEntry: (input: ImportEntryInput) => {
        const r = tracker.importManualEntry(input);
        if (!r.ok || !r.entry) throw new Error(r.error ?? 'Import failed');
        tracker.flush();
        return r.entry;
      },
      overwriteEntry: (id: string, values: TempoEntryValues) => {
        const r = tracker.overwriteEntryFromTempo(id, values);
        if (!r.ok) throw new Error(r.error ?? 'Update failed');
        tracker.flush();
      },
      deleteEntry: (id: string) => {
        const r = tracker.deleteManualEntry(id);
        if (!r.ok) throw new Error(r.error ?? 'Delete failed');
        tracker.flush();
      },
    };
  }

  /**
   * Adopt foreign Tempo worklogs as local manual entries (mirror import).
   * Body: {year?, month?, date?, worklogIds?} — a date implies its month;
   * no filter imports every foreign worklog of the month. Today's entries
   * go through the live tracker, past days straight to disk.
   */
  private async handleTempoImport(body: Record<string, unknown>): Promise<ApiResponse<TempoImportResponse>> {
    const today = this.deps.getCurrentDate();

    let date: string | undefined;
    if (body.date !== undefined && body.date !== null) {
      if (typeof body.date !== 'string' || !DATE_RE.test(body.date)) {
        return { ok: false, error: 'Invalid date. Use YYYY-MM-DD' };
      }
      date = body.date;
    }

    const year = typeof body.year === 'number' ? body.year : Number((date ?? today).slice(0, 4));
    const month = typeof body.month === 'number' ? body.month : Number((date ?? today).slice(5, 7));
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { ok: false, error: `Invalid year: ${body.year}` };
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return { ok: false, error: `Invalid month: ${body.month}` };
    }

    let worklogIds: number[] | undefined;
    if (body.worklogIds !== undefined && body.worklogIds !== null) {
      if (!Array.isArray(body.worklogIds) || body.worklogIds.some(id => typeof id !== 'number')) {
        return { ok: false, error: 'worklogIds must be an array of numbers' };
      }
      worklogIds = body.worklogIds as number[];
      if (worklogIds.length === 0) return { ok: false, error: 'worklogIds is empty' };
    }

    const secrets = tryLoadSecrets();
    if (!secrets || !secrets.Tempo_Token?.trim() || !isJiraConfigured(secrets)) {
      return { ok: false, error: 'Jira/Tempo tokens are not configured — set them in Settings' };
    }

    try {
      const result = await importTempoWorklogs(year, month, secrets, {
        config: this.deps.config,
        today,
        date,
        worklogIds,
        addEntryToday: this.liveToday().addEntry,
      });
      return { ok: true, data: result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Tempo month meta (schedule / approval) ───────────────────────

  private async handleTempoSchedule(url: URL): Promise<ApiResponse<TempoScheduleResponse>> {
    const parsed = this.resolveYearMonth(url);
    if ('error' in parsed) return { ok: false, error: parsed.error };

    const secrets = tryLoadSecrets();
    if (!secrets) return { ok: true, data: scheduleUnavailable('no-token') };
    try {
      return { ok: true, data: await resolveMonthSchedule(parsed.year, parsed.month, secrets) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleTempoApproval(url: URL): Promise<ApiResponse<TempoApprovalResponse>> {
    const parsed = this.resolveYearMonth(url);
    if ('error' in parsed) return { ok: false, error: parsed.error };

    const secrets = tryLoadSecrets();
    if (!secrets) return { ok: true, data: approvalUnavailable('no-token') };
    try {
      const fresh = url.searchParams.get('fresh') === '1';
      return { ok: true, data: await resolveMonthApproval(parsed.year, parsed.month, secrets, fresh ? 0 : undefined) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleTempoBalance(url: URL): Promise<ApiResponse<TempoBalanceResponse>> {
    const parsed = this.resolveYearMonth(url);
    if ('error' in parsed) return { ok: false, error: parsed.error };

    const secrets = tryLoadSecrets();
    if (!secrets) return { ok: true, data: balanceUnavailable(parsed.year, 'no-token') };
    try {
      return { ok: true, data: await resolveYearBalance(parsed.year, this.deps.getCurrentDate(), secrets) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────

  /** Candidates + watching repos that need synthetic cards (A-6). */
  private collectLiveExtras(): { candidates: readonly Session[]; watching: readonly WatchingRepo[]; now: string } {
    const tracker = this.deps.sessionTracker;
    const candidates = tracker.getCandidates();
    const occupied = new Set<string>([
      ...tracker.getOpenSessions().map(s => s.repo),
      ...candidates.map(s => s.repo),
    ]);
    return {
      candidates,
      watching: selectWatchingRepos(this.deps.getWatchingRepos(), occupied),
      now: new Date().toISOString(),
    };
  }

  private toSessionSummary(session: Session, tracker: SessionTracker): SessionSummary {
    const evalResult = tracker.getLastEvaluatorResult();
    const sessionScore = evalResult?.scores.get(session.id);
    const openPause = getOpenPause(session);
    const paused = tracker.hasOpenPause(session);
    const accruing = !paused && session.state === SessionState.Active && (sessionScore?.score ?? 0) > 0;

    return {
      id: session.id,
      repo: session.repo,
      task: session.task,
      branch: session.branch,
      state: session.state,
      startedAt: session.startedAt,
      activatedAt: session.activatedAt ?? null,
      lastSeenAt: session.lastSeenAt,
      paused,
      pauseSource: openPause?.source ?? null,
      effectiveDurationMs: computeEffectiveDuration(session),
      score: sessionScore?.score ?? 0,
      normalizedScore: sessionScore?.normalizedScore ?? 0,
      pauseEtaMs: accruing && sessionScore
        ? sessionScore.etaTicks * this.deps.config.session.diffPollSeconds * MS_PER_SECOND
        : null,
      isLeader: evalResult?.leaderId === session.id,
      sensitivity: tracker.getSessionSensitivity(session),
    };
  }

  private sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
    const enriched = { ...(data as Record<string, unknown>), apiVersion: API_VERSION };
    const body = JSON.stringify(enriched);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }


  private readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;

      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy();
          reject(new Error('Request body too large'));
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (size === 0) { resolve({}); return; }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
        } catch {
          reject(new Error('Invalid JSON body'));
        }
      });

      req.on('error', reject);
    });
  }
}

function isSensitivityLevel(value: string): value is SensitivityLevel {
  return value === SensitivityLevel.Low
    || value === SensitivityLevel.Normal
    || value === SensitivityLevel.Patient;
}
