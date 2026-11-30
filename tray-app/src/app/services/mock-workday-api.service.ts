import { Injectable } from '@angular/core';
import { WorkdayApiService } from './workday-api.service';
import {
  ApiResponse,
  TodayResponse,
  StatusResponse,
  SensitivityResponse,
  SensitivityLevel,
  SessionDeleteResponse,
  SessionStopResponse,
  TaskDeleteResponse,
  DaysResponse,
  MonthResponse,
  MonthDaySummary,
  MonthDayStatus,
  MonthDayTask,
  MonthSyncState,
  ConflictField,
  ConflictKind,
  EntryConflict,
  ResolveSide,
  SessionDetail,
  ScheduleDay,
  TempoScheduleResponse,
  TempoApprovalResponse,
  TempoBalanceResponse,
  TempoSyncResponse,
  TempoImportRequest,
  TempoImportResponse,
  TempoResolveResponse,
  PushResponse,
  SettingsResponse,
  SettingsPatch,
  AddRepoResponse,
  ResolveReposResponse,
  BrowsersResponse,
  OpenUrlResponse,
  UpdateCheckResponse,
  UpdateApplyResponse,
  ActivityTypesResponse,
  ManualEntry,
  ManualEntryResponse,
  ManualAddedResponse,
  ManualEntryDeleteResponse,
  ManualEntryInput,
  ManualEntryPatch,
  TimersResponse,
  TimerActionResponse,
  TimerBindInput,
  TimerState,
  DEVELOPMENT_ACTIVITY,
  Favorite,
  FavoritesResponse,
  FavoriteAddResponse,
  FavoriteRemoveResponse,
  FavoriteInput,
  normalizeFavName,
  JiraSearchHit,
  JiraSearchResponse,
  JiraProjectsResponse,
  ProjectRef,
  NotificationsResponse,
  NotificationAckAction,
  NotificationAckResponse,
  CalendarRefreshResponse,
  Suggestion,
  SuggestionsResponse,
  SuggestionsDayState,
  SuggestionAcceptRequest,
  SuggestionAcceptResponse,
  SuggestionTicket,
  SuggestionTimerResponse,
  SuggestedTimerSettings,
  SuggestionsMutedResponse,
  SuggestionUnmuteResponse,
  MutedSuggestionSeries,
  suggestionSourceRef,
  SetupResponse,
  SetupValidateRequest,
  SetupValidateResponse,
  SetupProbeResult,
} from '../models/workday.models';

// A manual timer as the mock keeps it: the share counted so far, and the
// moment it started running (null at rest).
interface MockTimer {
  readonly id: string;
  entryId: string | null;
  description: string;
  state: TimerState;
  shareMs: number;
  runningSince: number | null;
  credited: number;          // whole minutes of the share already in the entry
  touchedAt: string;
  hidden: boolean;
  sourceRef?: string;        // a no-ticket timer grown from a suggestion
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

// Local-only preview service — returns rich mock data so the UI can be
// inspected end-to-end without a running daemon. Selected through a query
// flag in app.config.ts (?mock=1) — never wired in production builds.
@Injectable()
export class MockWorkdayApiService extends WorkdayApiService {

  // Mutable so addRepo/removeRepo feels real in mock mode.
  private mockRepos: string[] = ['D:/work/web-frontend', 'D:/work/api-backend'];
  private mockSensitivity: SensitivityLevel = SensitivityLevel.Normal;
  private mockJiraConfigured = true;
  private mockTempoConfigured = true;
  private mockBoundaryHour = 4;
  private mockTimezone = 'Europe/Moscow';
  private mockTracking = { projectKeys: ['ATL'], branchOwners: ['jdoe'] };
  private mockProjectKeys: string[] = ['ATL'];
  private mockKnownProjects: ProjectRef[] = [
    { key: 'ATL', name: 'Core Platform', id: '10001' },
    { key: 'APP', name: 'Mobile App', id: '10002' },
    { key: 'OPS', name: 'Infra & Ops', id: '10003' },
    { key: 'WEB', name: 'Web Portal', id: '10004' },
  ];
  private mockActivityValues: string[] = ['Development', 'CodeReview', 'Other'];
  private mockCalendar = { enabled: true, hidePrivate: false };
  private mockBrowser: string | null = null;
  private mockDesktopWidget: boolean = true;
  private mockRoundingMinutes: number = 15;
  // Off like the daemon's default; ?suggested=1 starts with both switched on.
  private mockSuggestedTimers: SuggestedTimerSettings = typeof location !== 'undefined' && location.search.includes('suggested=1')
    ? { meeting: true, review: true }
    : { meeting: false, review: false };
  private mockCalendarConfigured = true;
  private mockCalendarFetchedAt = new Date(Date.now() - 25 * 60_000).toISOString();

  // Wizard preview: ?mock=1&setup=1 starts the mock unconfigured so the
  // whole setup flow can be walked in a plain browser.
  private readonly mockSetupMode = typeof location !== 'undefined' && location.search.includes('setup=1');
  private mockJiraBaseUrl = 'https://example.atlassian.net';
  private mockJiraEmail = 'jdoe@example.com';

  public constructor() {
    super();
    if (this.mockSetupMode) {
      this.mockJiraConfigured = false;
      this.mockTempoConfigured = false;
      this.mockCalendarConfigured = false;
      this.mockRepos = [];
      this.mockTracking = { projectKeys: ['PROJ'], branchOwners: [] };
      this.mockJiraBaseUrl = '';
      this.mockJiraEmail = '';
    }
  }

  // Mutable so add/edit manual entries feel real in mock mode.
  private mockManualEntries: ManualEntry[] = [
    { id: 'm1', task: 'ATL-6781', minutes: 15, description: 'daily standup',
      activity: 'Other', createdAt: this.iso(10, 0) },
    { id: 'm2', task: 'ATL-6712', minutes: 30, description: 'PR #214 review with team',
      activity: 'CodeReview', createdAt: this.iso(13, 30) },
    { id: 'm3', task: 'APP-1024', minutes: 45, description: 'sprint planning',
      activity: 'Other', createdAt: this.iso(15, 0) },
    // Manual added on a ticket with closed sessions — one record per ticket.
    { id: 'm4', task: 'ATL-6712', minutes: 85, description: '',
      activity: 'Development', createdAt: this.iso(12, 15), added: true },
    // Manual added on a ticket whose only session is live (s1).
    { id: 'm5', task: 'ATL-6781', minutes: 45, description: '',
      activity: 'Development', createdAt: this.iso(14, 40), added: true },
    // Named entry on the tracked ticket — the canonical 4-row block:
    // observed + manual added + Meeting + Code review.
    { id: 'm7', task: 'ATL-6712', minutes: 30, description: 'sprint planning',
      activity: 'Other', createdAt: this.iso(15, 30) },
  ];
  private mockEntrySeq = 8;
  // Sessions "removed" via deleteSession/deleteTask — filtered out of getToday.
  private mockDeletedSessionIds = new Set<string>();
  // Open sessions closed via stopSession — shown as closed in getToday.
  private mockStoppedSessionIds = new Set<string>();
  // Per-repo manual pause / sensitivity overrides, so the live rows react.
  private mockManualPaused = new Set<string>();
  private mockRepoSensitivity = new Map<string, SensitivityLevel>();

  private readonly today = (() => {
    const d = new Date();
    const yy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  })();

  private iso(h: number, m: number): string {
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.toISOString();
  }

  // The mock day runs on fictional clocks (presets stamped 09:00–15:00), so
  // new entries must NOT use the real wall clock — at night it sorts them to
  // the bottom of the newest-first feed. Monotonic stamps after every preset
  // keep them on top, like the real daemon's "now" does.
  private mockClockMin = 0;
  private nextCreatedAt(): string {
    return this.iso(17, this.mockClockMin++);
  }

  // Mock calendar behind the suggestion rows: two finished meetings and one
  // "happening now" (born at DTSTART), plus a private one — accept/dismiss
  // round-trip like the daemon's derived engine.
  // One row per resolution outcome: learned series prefill, a titleKey
  // conflict (candidates), an unknown meeting, a private one.
  private readonly mockMeetings: Suggestion[] = [
    { uid: 'ev-standup', date: this.today, title: 'Daily standup',
      start: this.iso(9, 30), end: this.iso(9, 45), plannedMinutes: 15,
      ongoing: false, isPrivate: false, source: 'meeting',
      resolved: { task: 'ATL-101', activity: 'Other', description: 'Daily', level: 'series' } },
    { uid: 'ev-groom', date: this.today, title: 'Backlog grooming — payments squad',
      start: this.iso(13, 0), end: this.iso(14, 0), plannedMinutes: 60,
      ongoing: false, isPrivate: false, source: 'meeting',
      candidates: [
        { task: 'ATL-205', activity: 'Other', lastUsedAt: this.iso(9, 0) },
        { task: 'ATL-118', activity: 'CodeReview', lastUsedAt: this.iso(8, 0) },
      ] },
    { uid: 'ev-sync', date: this.today, title: 'Design sync',
      start: this.iso(16, 0), end: this.iso(16, 30), plannedMinutes: 30,
      ongoing: true, isPrivate: false, source: 'meeting' },
    { uid: 'ev-private', date: this.today, title: 'Private appointment',
      start: this.iso(11, 0), end: this.iso(11, 30), plannedMinutes: 30,
      ongoing: false, isPrivate: true, source: 'meeting' },
    // Review suggestion: a colleague-branch checkout — always resolved,
    // static 30m default, title = the branch; its branch is still checked out.
    { uid: 'ATL-4512', date: this.today, title: 'ATL-4512-ivanov-payment-retry',
      start: this.iso(11, 40), end: this.iso(11, 40), plannedMinutes: 30,
      ongoing: true, isPrivate: false, source: 'review',
      resolved: { task: 'ATL-4512', activity: 'CodeReview', description: 'code review', level: 'source' } },
    { uid: 'ev-postmortem', date: this.today, title: 'Incident postmortem',
      start: this.iso(10, 0), end: this.iso(10, 45), plannedMinutes: 45,
      ongoing: false, isPrivate: false, source: 'meeting' },
    { uid: 'ev-demo', date: this.today, title: 'Payments demo dry-run',
      start: this.iso(14, 30), end: this.iso(15, 0), plannedMinutes: 30,
      ongoing: false, isPrivate: false, source: 'meeting',
      resolved: { task: 'ATL-205', activity: 'Other', level: 'title' } },
    // The rest of the day — served only to all-day reads (includeFuture).
    { uid: 'ev-1on1', date: this.today, title: '1:1 with the lead',
      start: this.iso(17, 0), end: this.iso(17, 30), plannedMinutes: 30,
      ongoing: false, upcoming: true, isPrivate: false, source: 'meeting',
      resolved: { task: 'ATL-101', activity: 'Other', level: 'series' } },
    { uid: 'ev-review', date: this.today, title: 'Sprint review',
      start: this.iso(17, 30), end: this.iso(18, 30), plannedMinutes: 60,
      ongoing: false, upcoming: true, isPrivate: false, source: 'meeting',
      candidates: [
        { task: 'ATL-205', activity: 'Other', lastUsedAt: this.iso(9, 0) },
        { task: 'ATL-101', activity: 'Other', lastUsedAt: this.iso(8, 0) },
      ] },
    { uid: 'ev-guild', date: this.today, title: 'Architecture guild',
      start: this.iso(18, 30), end: this.iso(19, 30), plannedMinutes: 60,
      ongoing: false, upcoming: true, isPrivate: false, source: 'meeting' },
    { uid: 'ev-release', date: this.today, title: 'Release go/no-go',
      start: this.iso(19, 30), end: this.iso(19, 45), plannedMinutes: 15,
      ongoing: false, upcoming: true, isPrivate: false, source: 'meeting',
      resolved: { task: 'ATL-101', activity: 'Other', description: 'Release sync', level: 'series' } },
    { uid: 'ev-late-private', date: this.today, title: 'Private appointment',
      start: this.iso(20, 0), end: this.iso(20, 30), plannedMinutes: 30,
      ongoing: false, upcoming: true, isPrivate: true, source: 'meeting' },
  ];
  // The daemon's ensureFresh in miniature: an all-day read against a "stale"
  // feed waits like the real Outlook fetch does. A plain read marks the feed
  // stale again, so every switch-on of the mode shows the wait.
  private mockFeedFresh = false;
  private readonly mockDismissed = new Set<string>();
  private mockMuted: MutedSuggestionSeries[] = [];

  private buildToday(): TodayResponse {
    return {
      date: this.today,
      dayType: 'workday',
      status: 'active',
      sessions: [
        {
          id: 's1',
          repo: 'D:/work/web-frontend',
          task: 'ATL-6781',
          branch: 'ATL-6781-atemnov-save-fee-endpoints',
          state: 'active',
          startedAt: this.iso(9, 18),
          activatedAt: this.iso(9, 22),
          lastSeenAt: this.iso(16, 25),
          paused: false,
          pauseSource: null,
          effectiveDurationMs: 4 * 3600_000 + 12 * 60_000,
          score: 0.62,
          normalizedScore: 0.62,
          pauseEtaMs: 11 * 60_000,
          isLeader: true,
          sensitivity: SensitivityLevel.Normal,
          closedBy: null,
          evidence: { commits: 5, reflogEvents: 7, linesAdded: 312, linesRemoved: 88, filesChanged: 14 },
          pauseCount: 2,
          totalPauseDurationMs: 25 * 60_000,
        },
        {
          id: 's2',
          repo: 'D:/work/api-backend',
          task: 'APP-1024',
          branch: 'APP-1024-refactor-pricing-engine',
          state: 'pending',
          startedAt: this.iso(16, 5),
          activatedAt: null,
          lastSeenAt: this.iso(16, 25),
          paused: false,
          pauseSource: null,
          effectiveDurationMs: 5 * 60_000,
          score: 0.1,
          normalizedScore: 0.1,
          pauseEtaMs: null,
          isLeader: false,
          sensitivity: SensitivityLevel.Normal,
          closedBy: null,
          evidence: { commits: 0, reflogEvents: 1, linesAdded: 4, linesRemoved: 0, filesChanged: 1 },
          pauseCount: 0,
          totalPauseDurationMs: 0,
        },
        {
          id: 's3',
          repo: 'D:/work/infra-scripts',
          // Same ticket as s1, another repo — the hot card carries two pills
          // in a row: the accruing one and the frozen one.
          task: 'ATL-6781',
          branch: 'ATL-6781-atemnov-fee-pipeline-env',
          // Idle = activated then auto-paused; a never-activated session can't
          // be idle (real-data invariant, add-time gate relies on it).
          state: 'active',
          startedAt: this.iso(11, 30),
          activatedAt: this.iso(11, 33),
          lastSeenAt: this.iso(11, 55),
          paused: true,
          pauseSource: 'idle_timeout',
          effectiveDurationMs: 22 * 60_000,
          score: 0.18,
          normalizedScore: 0.18,
          pauseEtaMs: null,
          isLeader: false,
          sensitivity: SensitivityLevel.Patient,
          closedBy: null,
          evidence: { commits: 0, reflogEvents: 1, linesAdded: 18, linesRemoved: 4, filesChanged: 2 },
          pauseCount: 1,
          totalPauseDurationMs: 8 * 60_000,
        },
        // Closed sessions
        {
          id: 'c1',
          repo: 'D:/work/web-frontend',
          task: 'ATL-6712',
          branch: 'ATL-6712-fix-leak',
          state: 'active',
          startedAt: this.iso(9, 18),
          activatedAt: this.iso(9, 22),
          lastSeenAt: this.iso(10, 45),
          paused: false,
          pauseSource: null,
          effectiveDurationMs: 1 * 3600_000 + 27 * 60_000,
          score: 0.6,
          normalizedScore: 0.6,
          pauseEtaMs: null,
          isLeader: false,
          sensitivity: SensitivityLevel.Normal,
          closedBy: 'idle_timeout',
          evidence: { commits: 1, reflogEvents: 2, linesAdded: 88, linesRemoved: 14, filesChanged: 5 },
          pauseCount: 0,
          totalPauseDurationMs: 0,
        },
        {
          // Second closed session on the same ticket, different repo — the
          // Logged tracked row folds them: Σ time, "2 repos", 2 breakdown rows.
          id: 'c4',
          repo: 'D:/work/api-backend',
          task: 'ATL-6712',
          branch: 'ATL-6712-fix-leak-backend-endpoints',
          state: 'active',
          startedAt: this.iso(13, 5),
          activatedAt: this.iso(13, 8),
          lastSeenAt: this.iso(13, 50),
          paused: false,
          pauseSource: null,
          effectiveDurationMs: 45 * 60_000,
          score: 0.5,
          normalizedScore: 0.5,
          pauseEtaMs: null,
          isLeader: false,
          sensitivity: SensitivityLevel.Normal,
          closedBy: 'checkout_other_task',
          evidence: { commits: 1, reflogEvents: 2, linesAdded: 40, linesRemoved: 9, filesChanged: 3 },
          pauseCount: 0,
          totalPauseDurationMs: 0,
        },
        {
          id: 'c2',
          repo: 'D:/work/api-backend',
          task: 'APP-1019',
          branch: 'APP-1019-cleanup',
          state: 'active',
          startedAt: this.iso(11, 35),
          activatedAt: this.iso(11, 40),
          lastSeenAt: this.iso(12, 50),
          paused: false,
          pauseSource: null,
          effectiveDurationMs: 1 * 3600_000 + 15 * 60_000,
          score: 0.7,
          normalizedScore: 0.7,
          pauseEtaMs: null,
          isLeader: false,
          sensitivity: SensitivityLevel.Normal,
          closedBy: 'superseded',
          evidence: { commits: 2, reflogEvents: 3, linesAdded: 124, linesRemoved: 22, filesChanged: 6 },
          pauseCount: 0,
          totalPauseDurationMs: 0,
        },
        {
          id: 'c3',
          repo: 'D:/work/infra-scripts',
          task: null,
          branch: 'main',
          state: 'pending',
          startedAt: this.iso(14, 10),
          activatedAt: null,
          lastSeenAt: this.iso(14, 30),
          paused: false,
          pauseSource: null,
          effectiveDurationMs: 20 * 60_000,
          score: 0.2,
          normalizedScore: 0.2,
          pauseEtaMs: null,
          isLeader: false,
          sensitivity: SensitivityLevel.Patient,
          closedBy: 'manual',
          evidence: { commits: 0, reflogEvents: 1, linesAdded: 3, linesRemoved: 1, filesChanged: 1 },
          pauseCount: 0,
          totalPauseDurationMs: 0,
        },
      ],
      manualEntries: [...this.mockManualEntries],
      totalEffectiveMs: 7 * 3600_000,
      signalCount: 42,
      claimedMs: this.mockManualMinutes() * 60_000,
      dayStart: this.iso(9, 18),
      activeIntervals: [
        { from: this.iso(9, 18),  to: this.iso(10, 45), sessionId: 'c1', repo: 'D:/work/web-frontend' },
        { from: this.iso(11, 0),  to: this.iso(11, 30), sessionId: 's1', repo: 'D:/work/web-frontend' },
        { from: this.iso(11, 35), to: this.iso(11, 55), sessionId: 's3', repo: 'D:/work/infra-scripts' },
        { from: this.iso(13, 8),  to: this.iso(14, 50), sessionId: 'c2', repo: 'D:/work/api-backend' },
        { from: this.iso(15, 5),  to: this.iso(16, 10), sessionId: 's1', repo: 'D:/work/web-frontend' },
        { from: this.iso(16, 12), to: this.iso(16, 25), sessionId: 's2', repo: 'D:/work/api-backend' },
      ],
      downtimeMs: 1 * 3600_000 + 12 * 60_000,
      issueSummaries: {
        'ATL-6781': 'Daily standup and team sync',
        'ATL-6712': 'Existing Transaction: add missing reactive behaviour for Policy Dictionaries',
        'APP-1019': 'Pricing engine: clean up dead code branches',
        // Accepted-suggestion tickets — the real daemon backfills these too.
        'ATL-101': 'Team ceremonies & sync rituals',
        'ATL-205': 'Payments backlog refinement',
        'ATL-118': 'Payments squad: grooming & planning',
        'ATL-4512': '[DEV] Payment retry: dedupe idempotency keys',
        // APP-1024 left unmapped → its Logged row shows the "name not cached" placeholder
      },
    };
  }

  async getToday(): Promise<ApiResponse<TodayResponse>> {
    // Timers first: the read credits their minutes into the entries.
    const timers = this.mockTimersData();
    const timerCounts = this.mockTimerRunning();
    const day = this.buildToday();
    const sessions = day.sessions
      .filter(s => !this.mockDeletedSessionIds.has(s.id))
      .map(s => this.mockStoppedSessionIds.has(s.id) ? { ...s, closedBy: 'manual_stop' } : s)
      .map(s => s.closedBy ? s : {
        ...s,
        sensitivity: this.mockRepoSensitivity.get(s.repo) ?? s.sensitivity,
        ...(this.mockManualPaused.has(s.repo) ? { paused: true, pauseSource: 'manual' } : {}),
      })
      // One counts at a time: under a running timer the tracking session waits.
      .map(s => timerCounts && !s.closedBy && !s.paused && s.state === 'active'
        ? { ...s, paused: true, pauseSource: 'superseded', isLeader: false, pauseEtaMs: null }
        : s);
    return { ok: true, data: { ...day, sessions, timers } };
  }

  async getDay(_date: string): Promise<ApiResponse<TodayResponse>> {
    return this.getToday();
  }

  async getDays(): Promise<ApiResponse<DaysResponse>> {
    return { ok: true, data: { dates: [this.today] } };
  }

  async getStatus(): Promise<ApiResponse<StatusResponse>> {
    return {
      ok: true,
      data: {
        running: true, pid: 1234, date: this.today, uptime: 3600,
        jiraBaseUrl: 'https://your-company.atlassian.net',
        calendar: {
          configured: this.mockCalendarConfigured,
          lastFetchAt: this.mockCalendarConfigured ? this.mockCalendarFetchedAt : null,
          lastError: null,
          instanceCount: this.mockCalendarConfigured ? this.mockMeetings.length : 0,
        },
      },
    };
  }

  async pause(repo?: string): Promise<ApiResponse<{ paused: string[] }>> {
    await delay(1200); // the daemon's flush + forced tick takes a second or two
    if (repo) this.mockManualPaused.add(repo);
    return { ok: true, data: { paused: repo ? [repo] : [] } };
  }

  async resume(repo?: string): Promise<ApiResponse<{ resumed: string[] }>> {
    await delay(1200);
    if (!repo) return { ok: true, data: { resumed: [] } };
    const resumed = this.mockManualPaused.delete(repo) ? [repo] : [];
    return { ok: true, data: { resumed } };
  }

  // Mirrors the daemon: setting the sensitivity also clears a manual pause,
  // unless keepPause asks to leave it.
  async sensitivity(level: SensitivityLevel, repo?: string, keepPause?: boolean): Promise<ApiResponse<SensitivityResponse>> {
    await delay(1200);
    if (repo) {
      this.mockRepoSensitivity.set(repo, level);
      if (!keepPause) this.mockManualPaused.delete(repo);
    }
    return { ok: true, data: { repo: repo ?? null, level } };
  }

  async setManualAdded(task: string, minutes: number, _date?: string): Promise<ApiResponse<ManualAddedResponse>> {
    await delay(150);
    const entry = minutes > 0 ? this.putMockAdded(task, minutes) : null;
    if (!entry) this.mockManualEntries = this.mockManualEntries.filter(e => !(e.added && e.task === task));
    return {
      ok: true,
      data: { task, minutes, entryId: entry?.id ?? null, date: this.today,
              totalManualMinutes: this.mockManualMinutes() },
    };
  }

  // Mirrors the daemon: one manual added record per ticket, minutes absolute.
  private putMockAdded(task: string, minutes: number): ManualEntry {
    const existing = this.mockManualEntries.find(e => e.added && e.task === task);
    const entry: ManualEntry = existing
      ? { ...existing, minutes }
      : { id: `m${this.mockEntrySeq++}`, task, minutes, description: '',
          activity: DEVELOPMENT_ACTIVITY, createdAt: this.nextCreatedAt(), added: true };
    this.mockManualEntries = existing
      ? this.mockManualEntries.map(e => e === existing ? entry : e)
      : [...this.mockManualEntries, entry];
    return entry;
  }

  async stopSession(target: string): Promise<ApiResponse<SessionStopResponse>> {
    await delay(150);
    this.mockStoppedSessionIds.add(target);
    return { ok: true, data: { id: target, repo: 'mock', task: null, effectiveDurationMs: 0 } };
  }

  async deleteSession(target: string, _date?: string): Promise<ApiResponse<SessionDeleteResponse>> {
    await delay(150);
    this.mockDeletedSessionIds.add(target);
    return {
      ok: true,
      data: { id: target, repo: 'mock', task: null, effectiveDurationMs: 0,
              date: this.today, dayFileDeleted: false, dayWasPushed: false },
    };
  }

  async deleteTask(task: string, _date?: string, includeOpen?: boolean): Promise<ApiResponse<TaskDeleteResponse>> {
    await delay(150);
    for (const s of this.buildToday().sessions) {
      if (s.task === task && (s.closedBy || includeOpen || this.mockStoppedSessionIds.has(s.id))) this.mockDeletedSessionIds.add(s.id);
    }
    const entries = this.mockManualEntries.filter(e => e.added && e.task === task);
    this.mockManualEntries = this.mockManualEntries.filter(e => !(e.added && e.task === task));
    return {
      ok: true,
      data: { task, date: this.today, deletedSessions: 0, deletedEntries: entries.length,
              removedMs: entries.reduce((sum, e) => sum + e.minutes, 0) * 60_000,
              dayFileDeleted: false, dayWasPushed: false },
    };
  }

  async stop(): Promise<ApiResponse<unknown>> {
    return { ok: true, data: {} };
  }

  async startDaemon(): Promise<void> {
    // no-op in mock
  }

  private mockAutostart = true;

  async isDaemonManuallyStopped(): Promise<boolean> {
    return false;
  }

  async getAutostartEnabled(): Promise<boolean> {
    return this.mockAutostart;
  }

  async setAutostartEnabled(enabled: boolean): Promise<void> {
    this.mockAutostart = enabled;
  }

  // ─── Manual entries mocks ─────────────────────────────────────────────

  private mockManualMinutes(): number {
    return this.mockManualEntries.reduce((sum, e) => sum + e.minutes, 0);
  }

  async getActivityTypes(): Promise<ApiResponse<ActivityTypesResponse>> {
    return { ok: true, data: { key: '_Activity_', fromCache: true, activities: MOCK_ACTIVITIES, allowed: [...this.mockActivityValues] } };
  }

  async refreshActivityTypes(): Promise<ApiResponse<ActivityTypesResponse>> {
    await delay(500); // simulates the Tempo work-attributes round-trip
    return this.getActivityTypes();
  }

  async addManualEntry(input: ManualEntryInput): Promise<ApiResponse<ManualEntryResponse>> {
    await delay(150);
    if (!input.task) return { ok: false, error: 'Missing task' };
    const activity = input.activity || 'Other';
    if (!input.description.trim() && activity !== DEVELOPMENT_ACTIVITY) {
      return { ok: false, error: 'Description is required (only Development may omit it)' };
    }
    // Mirrors the daemon: a bare Development add lands on the ticket's record.
    if (!input.description.trim() && activity === DEVELOPMENT_ACTIVITY) {
      const total = (this.mockManualEntries.find(e => e.added && e.task === input.task)?.minutes ?? 0) + input.minutes;
      return { ok: true, data: this.toEntryResponse(this.putMockAdded(input.task, total)) };
    }
    const entry: ManualEntry = {
      id: `m${this.mockEntrySeq++}`,
      task: input.task,
      minutes: input.minutes,
      description: input.description.trim(),
      activity,
      createdAt: this.nextCreatedAt(),
    };
    this.mockManualEntries = [...this.mockManualEntries, entry];
    return { ok: true, data: this.toEntryResponse(entry) };
  }

  async updateManualEntry(target: string, patch: ManualEntryPatch, _date?: string): Promise<ApiResponse<ManualEntryResponse>> {
    await delay(150);
    this.creditMockTimers(Date.now());
    const idx = this.mockManualEntries.findIndex(e => e.id === target);
    if (idx < 0) return { ok: false, error: `Manual entry not found: ${target}` };
    const updated: ManualEntry = {
      ...this.mockManualEntries[idx],
      minutes: patch.minutes ?? this.mockManualEntries[idx].minutes,
      description: (patch.description ?? this.mockManualEntries[idx].description).trim(),
      activity: patch.activity ?? this.mockManualEntries[idx].activity,
    };
    if (!updated.description && updated.activity !== DEVELOPMENT_ACTIVITY) {
      return { ok: false, error: 'Description is required (only Development may omit it)' };
    }
    this.fitMockTimer(target, updated.minutes);
    return { ok: true, data: this.toEntryResponse(this.settleMockEntry(idx, updated)) };
  }

  // Mirrors the daemon: Development without a description is the ticket's
  // one bare record. Given a text (or another type) it is an entry of its
  // own under the same id; a Development entry that lost its text goes into
  // the bare record, its timer along.
  private settleMockEntry(idx: number, updated: ManualEntry): ManualEntry {
    const before = this.mockManualEntries[idx];
    const bare = !updated.description && updated.activity === DEVELOPMENT_ACTIVITY;
    if (before.added || !bare) {
      const { added: _added, ...named } = updated;
      const entry: ManualEntry = bare ? updated : named;
      this.mockManualEntries = this.mockManualEntries.map((e, i) => i === idx ? entry : e);
      return entry;
    }
    this.mockManualEntries = this.mockManualEntries.filter((_e, i) => i !== idx);
    const record = this.mockManualEntries.find(e => e.added && e.task === updated.task);
    const target = this.putMockAdded(updated.task, (record?.minutes ?? 0) + updated.minutes);
    for (const timer of this.mockTimers) {
      if (timer.entryId === before.id) timer.entryId = target.id;
    }
    return target;
  }

  // A number typed into the entry leaves its timer alone; only a number
  // smaller than what the timer counted cuts the timer down to it.
  private fitMockTimer(entryId: string, minutes: number): void {
    const timer = this.mockTimers.find(t => t.entryId === entryId);
    if (!timer || minutes >= timer.credited) return;
    timer.shareMs = minutes * 60_000;
    timer.credited = minutes;
    if (timer.runningSince !== null) timer.runningSince = Date.now();
  }

  async deleteManualEntry(target: string, _date?: string): Promise<ApiResponse<ManualEntryDeleteResponse>> {
    await delay(150);
    const removed = this.mockManualEntries.find(e => e.id === target);
    if (!removed) return { ok: false, error: `Manual entry not found: ${target}` };
    this.mockManualEntries = this.mockManualEntries.filter(e => e.id !== target);
    this.mockTimers = this.mockTimers.filter(t => t.entryId !== target);
    return {
      ok: true,
      data: { id: removed.id, task: removed.task, minutes: removed.minutes,
              totalManualMinutes: this.mockManualMinutes() },
    };
  }

  private toEntryResponse(entry: ManualEntry): ManualEntryResponse {
    return {
      id: entry.id, task: entry.task, minutes: entry.minutes,
      description: entry.description, activity: entry.activity,
      ...(entry.added ? { added: true as const } : {}),
      totalManualMinutes: this.mockManualMinutes(),
    };
  }

  // ─── Manual timer mocks ───────────────────────────────────────────────
  // The daemon's rules in miniature: a timer feeds its entry whole minutes
  // and remembers its share; one timer is live at a time; a running timer
  // supersedes the tracking session (see getToday). No takeover by edits —
  // the mock's sessions never move. ?timers=1 starts with a few timers.

  private mockTimers: MockTimer[] = typeof location !== 'undefined' && location.search.includes('timers=1')
    ? [
        { id: 't1', entryId: 'm2', description: '', state: TimerState.Paused, shareMs: 12 * 60_000,
          runningSince: null, credited: 12, touchedAt: minutesAgo(180), hidden: false },
        { id: 't2', entryId: null, description: 'helped the ops team with the deploy', state: TimerState.Paused,
          shareMs: 12 * 60_000 + 40_000, runningSince: null, credited: 0, touchedAt: minutesAgo(90), hidden: false },
        { id: 't3', entryId: null, description: 'incident call', state: TimerState.Running,
          shareMs: 47 * 60_000 + 15_000, runningSince: Date.now(), credited: 0, touchedAt: minutesAgo(47), hidden: false },
      ]
    : [];
  private mockTimerSeq = 4;
  private mockTimerBirth: { id: string; displaced: { id: string; state: TimerState } | null } | null = null;

  private mockTimerShare(timer: MockTimer, nowMs: number): number {
    return timer.shareMs + (timer.runningSince !== null ? nowMs - timer.runningSince : 0);
  }

  private mockTimerRunning(): boolean {
    return this.mockTimers.some(t => t.state === TimerState.Running);
  }

  // Whole minutes every timer has counted go into its entry.
  private creditMockTimers(nowMs: number): void {
    for (const timer of this.mockTimers) {
      if (timer.entryId === null) continue;
      const credited = Math.floor(this.mockTimerShare(timer, nowMs) / 60_000);
      if (credited === timer.credited) continue;
      const delta = credited - timer.credited;
      timer.credited = credited;
      this.mockManualEntries = this.mockManualEntries.map(e =>
        e.id === timer.entryId ? { ...e, minutes: e.minutes + delta } : e);
    }
  }

  private mockTimersData(): TimersResponse {
    const nowMs = Date.now();
    this.creditMockTimers(nowMs);
    return {
      date: this.today,
      asOf: new Date(nowMs).toISOString(),
      counting: this.mockTimerRunning() ? 'timer' : 'session',
      desktopWidget: this.mockDesktopWidget,
      timers: this.mockTimers.map(timer => {
        const entry = this.mockManualEntries.find(e => e.id === timer.entryId);
        const share = this.mockTimerShare(timer, nowMs);
        const typed = entry ? entry.minutes - timer.credited : 0;
        return {
          id: timer.id,
          state: timer.state,
          entryId: timer.entryId,
          task: entry?.task ?? null,
          activity: entry?.activity ?? null,
          added: entry?.added === true,
          description: entry ? entry.description : timer.description,
          totalMs: typed * 60_000 + share,
          shareMs: share,
          handMinutes: typed,
          hidden: timer.hidden,
          touchedAt: timer.touchedAt,
          ...(timer.entryId === null && timer.sourceRef ? { sourceRef: timer.sourceRef } : {}),
        };
      }),
    };
  }

  private mockTimerAnswer(timerId: string | null, extra: Partial<TimerActionResponse> = {}): ApiResponse<TimerActionResponse> {
    return { ok: true, data: { ...this.mockTimersData(), timerId, ...extra } };
  }

  private haltMockTimer(timer: MockTimer, nowMs: number): void {
    timer.shareMs = this.mockTimerShare(timer, nowMs);
    timer.runningSince = null;
    timer.state = TimerState.Paused;
  }

  // The timer runs; whatever other timer was live goes on pause.
  private runMockTimer(timer: MockTimer): { id: string; state: TimerState } | null {
    const nowMs = Date.now();
    let displaced: { id: string; state: TimerState } | null = null;
    for (const other of this.mockTimers) {
      if (other === timer || other.state === TimerState.Paused) continue;
      displaced = { id: other.id, state: other.state };
      this.haltMockTimer(other, nowMs);
    }
    if (timer.state !== TimerState.Running) {
      timer.state = TimerState.Running;
      timer.runningSince = nowMs;
    }
    timer.touchedAt = new Date(nowMs).toISOString();
    timer.hidden = false;
    return displaced;
  }

  private newMockTimer(entryId: string | null, description: string): MockTimer {
    const timer: MockTimer = {
      id: `t${this.mockTimerSeq++}`, entryId, description, state: TimerState.Paused,
      shareMs: 0, runningSince: null, credited: 0, touchedAt: new Date().toISOString(), hidden: false,
    };
    this.mockTimers.push(timer);
    return timer;
  }

  async getTimers(): Promise<ApiResponse<TimersResponse>> {
    return { ok: true, data: this.mockTimersData() };
  }

  async newTimer(description?: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(120);
    const timer = this.newMockTimer(null, (description ?? '').trim());
    this.mockTimerBirth = { id: timer.id, displaced: this.runMockTimer(timer) };
    return this.mockTimerAnswer(timer.id);
  }

  async startTimer(timerId: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(120);
    const timer = this.mockTimers.find(t => t.id === timerId);
    if (!timer) return { ok: false, error: `Timer not found: ${timerId}` };
    this.runMockTimer(timer);
    return this.mockTimerAnswer(timer.id);
  }

  async startEntryTimer(entryId: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(120);
    if (!this.mockManualEntries.some(e => e.id === entryId)) return { ok: false, error: `Manual entry not found: ${entryId}` };
    const timer = this.mockTimers.find(t => t.entryId === entryId) ?? this.newMockTimer(entryId, '');
    this.runMockTimer(timer);
    return this.mockTimerAnswer(timer.id);
  }

  async pauseTimer(timerId?: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(120);
    const timer = timerId
      ? this.mockTimers.find(t => t.id === timerId)
      : this.mockTimers.find(t => t.state !== TimerState.Paused);
    if (!timer) return { ok: false, error: timerId ? `Timer not found: ${timerId}` : 'No timer is running' };
    this.haltMockTimer(timer, Date.now());
    timer.touchedAt = new Date().toISOString();
    return this.mockTimerAnswer(timer.id);
  }

  async describeTimer(timerId: string, description: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(120);
    const timer = this.mockTimers.find(t => t.id === timerId);
    if (!timer) return { ok: false, error: `Timer not found: ${timerId}` };
    if (timer.entryId === null) {
      timer.description = description.trim();
      return this.mockTimerAnswer(timer.id);
    }
    // A timer with a ticket has no text of its own: this edits its entry.
    const idx = this.mockManualEntries.findIndex(e => e.id === timer.entryId);
    if (idx < 0) return { ok: false, error: `Manual entry not found: ${timer.entryId}` };
    const edited: ManualEntry = { ...this.mockManualEntries[idx], description: description.trim() };
    if (!edited.description && edited.activity !== DEVELOPMENT_ACTIVITY) {
      return { ok: false, error: 'Description is required (only Development may omit it)' };
    }
    return this.mockTimerAnswer(timer.id, { entry: this.toEntryResponse(this.settleMockEntry(idx, edited)) });
  }

  async bindTimer(timerId: string, input: TimerBindInput): Promise<ApiResponse<TimerActionResponse>> {
    await delay(250);
    const timer = this.mockTimers.find(t => t.id === timerId);
    if (!timer) return { ok: false, error: `Timer not found: ${timerId}` };
    if (timer.entryId !== null) return { ok: false, error: 'The timer already has a ticket' };
    const description = input.description.trim();
    const sourceRef = timer.sourceRef;
    const bare = !description && input.activity === DEVELOPMENT_ACTIVITY && !sourceRef;
    if (!description && input.activity !== DEVELOPMENT_ACTIVITY) {
      return { ok: false, error: 'Description is required (only Development may omit it)' };
    }

    let entry: ManualEntry;
    if (bare) {
      const record = this.mockManualEntries.find(e => e.added && e.task === input.task);
      entry = this.putMockAdded(input.task, record?.minutes ?? 0);
    } else {
      entry = { id: `m${this.mockEntrySeq++}`, task: input.task, minutes: 0, description,
                activity: input.activity, createdAt: this.nextCreatedAt(), ...(sourceRef ? { sourceRef } : {}) };
      this.mockManualEntries = [...this.mockManualEntries, entry];
    }
    delete timer.sourceRef;
    const nowMs = Date.now();
    if (input.minutes !== undefined) {
      // The record gets the typed number; the timer keeps what it counted and
      // is cut down only when the number is smaller.
      const typed = input.minutes;
      const counted = Math.floor(this.mockTimerShare(timer, nowMs) / 60_000);
      if (typed < counted) {
        timer.shareMs = typed * 60_000;
        if (timer.runningSince !== null) timer.runningSince = nowMs;
      }
      const byHand = Math.max(0, typed - counted);
      this.mockManualEntries = this.mockManualEntries.map(e => e.id === entry.id ? { ...e, minutes: e.minutes + byHand } : e);
    }
    const resident = this.mockTimers.find(t => t.entryId === entry.id);
    if (resident) {
      // The record already has a timer: it takes this one in and keeps its place.
      resident.shareMs += this.mockTimerShare(timer, nowMs);
      if (resident.state === TimerState.Paused && timer.state !== TimerState.Paused) {
        resident.state = timer.state;
        resident.runningSince = timer.state === TimerState.Running ? nowMs : null;
      }
      this.mockTimers = this.mockTimers.filter(t => t !== timer);
    } else {
      timer.entryId = entry.id;
      timer.description = '';
    }
    const data = this.mockTimersData();
    const landed = this.mockManualEntries.find(e => e.id === entry.id) ?? entry;
    return { ok: true, data: { ...data, timerId: (resident ?? timer).id, entry: this.toEntryResponse(landed) } };
  }

  async removeEntryTimer(entryId: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(150);
    const timer = this.mockTimers.find(t => t.entryId === entryId);
    if (!timer) return { ok: false, error: `No timer on entry: ${entryId}` };
    this.haltMockTimer(timer, Date.now());
    this.creditMockTimers(Date.now());
    const entry = this.mockManualEntries.find(e => e.id === entryId);
    if (!entry) return { ok: false, error: `Manual entry not found: ${entryId}` };
    if (entry.minutes - timer.credited < 1) return { ok: false, error: 'Nothing typed by hand — delete the entry instead' };
    const removedMinutes = timer.credited;
    const kept: ManualEntry = { ...entry, minutes: entry.minutes - removedMinutes };
    this.mockManualEntries = this.mockManualEntries.map(e => e.id === entryId ? kept : e);
    this.mockTimers = this.mockTimers.filter(t => t !== timer);
    return this.mockTimerAnswer(null, { entry: this.toEntryResponse(kept), removedMinutes });
  }

  async deleteTimer(timerId: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(120);
    const timer = this.mockTimers.find(t => t.id === timerId);
    if (!timer) return { ok: false, error: `Timer not found: ${timerId}` };
    const entryId = timer.entryId;
    if (entryId === null) {
      this.mockTimers = this.mockTimers.filter(t => t !== timer);
      return this.mockTimerAnswer(null);
    }
    // A timer with a ticket leaves its entry with the time it counted; an
    // entry grown from the timer alone goes with it.
    this.haltMockTimer(timer, Date.now());
    this.creditMockTimers(Date.now());
    const entry = this.mockManualEntries.find(e => e.id === entryId);
    if (entry && entry.minutes - timer.credited >= 1) return this.removeEntryTimer(entryId);
    this.mockManualEntries = this.mockManualEntries.filter(e => e.id !== entryId);
    this.mockTimers = this.mockTimers.filter(t => t !== timer);
    return this.mockTimerAnswer(null);
  }

  async cancelTimer(timerId: string): Promise<ApiResponse<TimerActionResponse>> {
    await delay(120);
    const timer = this.mockTimers.find(t => t.id === timerId);
    if (!timer) return { ok: false, error: `Timer not found: ${timerId}` };
    if (timer.entryId !== null || timer.description !== '') {
      return { ok: false, error: 'Only a fresh timer without ticket and description can be cancelled' };
    }
    this.mockTimers = this.mockTimers.filter(t => t !== timer);
    const displaced = this.mockTimerBirth?.id === timerId ? this.mockTimerBirth.displaced : null;
    this.mockTimerBirth = null;
    const previous = displaced ? this.mockTimers.find(t => t.id === displaced.id) : undefined;
    if (previous && displaced && previous.state === TimerState.Paused) {
      previous.state = displaced.state;
      previous.runningSince = displaced.state === TimerState.Running ? Date.now() : null;
    }
    return this.mockTimerAnswer(null);
  }

  async hideTimer(timerId: string): Promise<ApiResponse<TimerActionResponse>> {
    const timer = this.mockTimers.find(t => t.id === timerId);
    if (!timer) return { ok: false, error: `Timer not found: ${timerId}` };
    if (timer.state !== TimerState.Paused) return { ok: false, error: 'Only a paused timer can be hidden' };
    timer.hidden = true;
    return this.mockTimerAnswer(timer.id);
  }

  // ─── Favorites mocks ──────────────────────────────────────────────────

  private mockFavorites: Favorite[] = [
    { id: 'f1', name: 'standup',      task: 'ATL-10',   minutes: 15, activity: 'Other',          createdAt: this.iso(9, 0) },
    { id: 'f2', name: 'code review',  task: 'ATL-6712', minutes: 30, activity: 'CodeReview',     createdAt: this.iso(9, 0) },
    { id: 'f3', name: 'planning',     task: 'ATL-10',   minutes: 60, activity: 'Other',          createdAt: this.iso(9, 0) },
    { id: 'f4', name: 'estimation',   task: 'ATL-6802', minutes: 45, activity: 'Estimation',     createdAt: this.iso(9, 0) },
    { id: 'f5', name: 'arch review',  task: 'ATL-6900', minutes: 45, activity: 'DesignAnalysis', createdAt: this.iso(9, 0) },
  ];
  private mockFavSeq = 6;

  async getFavorites(): Promise<ApiResponse<FavoritesResponse>> {
    return { ok: true, data: { favorites: [...this.mockFavorites] } };
  }

  async addFavorite(input: FavoriteInput): Promise<ApiResponse<FavoriteAddResponse>> {
    await delay(150);
    if (!input.task) return { ok: false, error: 'Task is required' };
    if (!input.name) return { ok: false, error: 'Name is required' };
    // Duplicate rule mirrors the daemon: task + name + minutes is the identity.
    const dup = this.mockFavorites.some(f =>
      f.task.toLowerCase() === input.task.toLowerCase()
      && normalizeFavName(f.name) === normalizeFavName(input.name)
      && f.minutes === input.minutes);
    if (dup) return { ok: false, error: `Already in favorites: ${input.task} — "${input.name}"` };
    const added: Favorite = {
      id: `f${this.mockFavSeq++}`,
      name: input.name,
      task: input.task,
      minutes: input.minutes,
      activity: input.activity || 'Other',
      createdAt: this.iso(12, 0),
    };
    this.mockFavorites = [...this.mockFavorites, added];
    return { ok: true, data: { added, favorites: [...this.mockFavorites] } };
  }

  async removeFavorite(target: string): Promise<ApiResponse<FavoriteRemoveResponse>> {
    await delay(150);
    const removed = this.mockFavorites.find(f => f.id === target);
    if (!removed) return { ok: false, error: `Favorite not found: ${target}` };
    this.mockFavorites = this.mockFavorites.filter(f => f !== removed);
    return { ok: true, data: { removed, favorites: [...this.mockFavorites] } };
  }

  // ─── Jira search mock ─────────────────────────────────────────────────

  private static readonly MOCK_JIRA_ISSUES: readonly JiraSearchHit[] = [
    { key: 'ATL-7001', summary: 'Payment gateway timeout on 3DS callback' },
    { key: 'ATL-7002', summary: 'Reactivity: stale premium after coverage change' },
    { key: 'ATL-7014', summary: 'Save pipeline drops middle names on import' },
    { key: 'ATL-7020', summary: 'Organization tree: drag-and-drop reorder' },
    { key: 'ATL-7031', summary: 'Feature flags cleanup for Q3 release' },
    { key: 'ATL-6712', summary: 'Code review automation for policy terms' },
  ];

  async searchJira(query: string): Promise<ApiResponse<JiraSearchResponse>> {
    await delay(400); // simulates the live-search latency the UI must absorb
    const q = query.trim().toLowerCase();
    if (q.length < 2) return { ok: true, data: { hits: [] } };
    const hits = MockWorkdayApiService.MOCK_JIRA_ISSUES.filter(issue =>
      issue.key.toLowerCase().includes(q) || issue.summary.toLowerCase().includes(q));
    return { ok: true, data: { hits } };
  }

  async getJiraInProgress(): Promise<ApiResponse<JiraSearchResponse>> {
    await delay(250);
    return { ok: true, data: { hits: MockWorkdayApiService.MOCK_JIRA_ISSUES.slice(0, 4) } };
  }

  async getJiraProjects(): Promise<ApiResponse<JiraProjectsResponse>> {
    await delay(120);
    return { ok: true, data: { projects: this.mockKnownProjects.map(p => ({ ...p })), selected: [...this.mockProjectKeys] } };
  }

  async refreshJiraProjects(): Promise<ApiResponse<JiraProjectsResponse>> {
    await delay(500); // simulates the Jira /project/search round-trip
    return { ok: true, data: { projects: this.mockKnownProjects.map(p => ({ ...p })), selected: [...this.mockProjectKeys] } };
  }

  // ─── Timesheets / Settings mocks ──────────────────────────────────────

  async getMonth(year: number, month: number): Promise<ApiResponse<MonthResponse>> {
    await delay(200);
    return { ok: true, data: buildMockMonth(year, month, this.today, this.mockResolved) };
  }

  async pushToTempo(_from: string, _to: string, _force = false, _stopTracking = false): Promise<ApiResponse<PushResponse>> {
    await delay(400);
    return {
      ok: true,
      data: { dryRun: false, plan: [], result: { posted: 3, updated: 1, deleted: 0, skipped: 12, failed: 0 } },
    };
  }

  async syncTempo(year: number, month: number): Promise<ApiResponse<TempoSyncResponse>> {
    await delay(600);
    const mm = `${year}-${String(month).padStart(2, '0')}`;
    const conflicts = buildMockMonth(year, month, this.today, this.mockResolved).days
      .reduce((sum, d) => sum + (d.conflicts?.length ?? 0), 0);
    return {
      ok: true,
      data: { month: mm, syncedAt: new Date().toISOString(), worklogCount: 42, adopted: [], fastForwarded: 0, linked: 0, conflicts },
    };
  }

  // Resolved conflicts: "date|entryId" → the side taken (the month rebuilds from it).
  private readonly mockResolved = new Map<string, ResolveSide>();

  async resolveConflict(date: string, entryId: string, side: ResolveSide): Promise<ApiResponse<TempoResolveResponse>> {
    await delay(300);
    const [year, month] = date.split('-').map(Number);
    const conflict = buildMockMonth(year, month, this.today, this.mockResolved).days
      .find(d => d.date === date)?.conflicts?.find(c => c.entryId === entryId);
    if (!conflict) return { ok: false, error: `No conflict on ${date} for entry ${entryId}` };
    this.mockResolved.set(`${date}|${entryId}`, side);
    return {
      ok: true,
      data: { date, entryId, side, kind: conflict.kind, dateAfter: date, taskAfter: conflict.task, entryIdAfter: entryId },
    };
  }

  async importTempo(request: TempoImportRequest): Promise<ApiResponse<TempoImportResponse>> {
    await delay(500);
    const mm = request.date?.slice(0, 7)
      ?? `${request.year ?? 2026}-${String(request.month ?? 1).padStart(2, '0')}`;
    return { ok: true, data: { month: mm, syncedAt: new Date().toISOString(), imported: request.worklogIds?.length ?? 1, failed: 0, items: [] } };
  }

  async getTempoSchedule(year: number, month: number): Promise<ApiResponse<TempoScheduleResponse>> {
    await delay(150);
    const days = buildMockSchedule(year, month);
    return {
      ok: true,
      data: {
        available: true,
        days,
        requiredSecondsTotal: days.reduce((s, d) => s + d.requiredSeconds, 0),
        fromCache: true,
      },
    };
  }

  async getTempoApproval(year: number, month: number, _fresh = false): Promise<ApiResponse<TempoApprovalResponse>> {
    await delay(150);
    const [ty, tm] = this.today.split('-').map(Number);
    const isPast = year < ty || (year === ty && month < tm);
    const isFuture = year > ty || (year === ty && month > tm);
    return {
      ok: true,
      data: {
        available: true,
        period: null,
        statusKey: isFuture ? null : (isPast ? 'APPROVED' : 'OPEN'),
        closed: isPast,
        requiredSeconds: null,
        timeSpentSeconds: null,
        canSubmit: false,
        fromCache: true,
      },
    };
  }

  async getTempoBalance(year: number): Promise<ApiResponse<TempoBalanceResponse>> {
    await delay(150);
    const [ty, tm] = this.today.split('-').map(Number);
    const last = year < ty ? 12 : year === ty ? tm - 1 : 0;
    const months = Array.from({ length: last }, (_, i) => {
      const required = buildMockSchedule(year, i + 1).reduce((s, d) => s + d.requiredSeconds, 0);
      return {
        month: `${year}-${String(i + 1).padStart(2, '0')}`,
        statusKey: 'APPROVED',
        requiredSeconds: required,
        timeSpentSeconds: required + (i % 3) * 4 * 3600,
      };
    });
    return {
      ok: true,
      data: {
        available: true,
        year,
        months,
        balanceSeconds: months.reduce((s, m) => s + m.timeSpentSeconds - m.requiredSeconds, 0),
        fromCache: true,
      },
    };
  }

  // Notifications: mock mode never toasts — empty list, echo ack.
  async getNotifications(): Promise<ApiResponse<NotificationsResponse>> {
    return { ok: true, data: { notifications: [] } };
  }

  async ackNotification(id: string, action: NotificationAckAction): Promise<ApiResponse<NotificationAckResponse>> {
    return { ok: true, data: { id, status: action === 'shown' ? 'delivered' : 'consumed' } };
  }

  async refreshCalendar(): Promise<ApiResponse<CalendarRefreshResponse>> {
    return { ok: true, data: { fetchedAt: new Date().toISOString(), instanceCount: this.mockMeetings.length } };
  }

  // Same derivation as the daemon: calendar minus covered (an entry carrying
  // the meeting's sourceRef) minus dismissed.
  async getSuggestions(date?: string, includeFuture?: boolean): Promise<ApiResponse<SuggestionsResponse>> {
    await delay(includeFuture && !this.mockFeedFresh ? 2800 : 100);
    this.mockFeedFresh = includeFuture === true;
    const day = date ?? this.today;
    return { ok: true, data: this.suggestionsDay(day, includeFuture) };
  }

  async acceptSuggestion(request: SuggestionAcceptRequest): Promise<ApiResponse<SuggestionAcceptResponse>> {
    await delay(200);
    const meeting = this.mockMeetings.find(s => s.uid === request.uid && s.date === request.date);
    if (!meeting) return { ok: false, error: `No suggestion ${request.uid} in the mock calendar` };
    const sourceRef = suggestionSourceRef(meeting);
    if (this.mockManualEntries.some(e => e.sourceRef === sourceRef)) {
      return { ok: false, error: 'Meeting is already logged' };
    }
    const task = request.task || meeting.resolved?.task;
    if (!task) return { ok: false, error: 'Missing task (no learned resolution for this meeting)' };
    const entry: ManualEntry = {
      id: `m${this.mockEntrySeq++}`,
      task,
      minutes: request.minutes ?? meeting.plannedMinutes,
      description: request.description ?? meeting.resolved?.description ?? (meeting.isPrivate ? '' : meeting.title),
      activity: request.activity || meeting.resolved?.activity || 'Other',
      createdAt: this.nextCreatedAt(),
      sourceRef,
    };
    this.mockManualEntries.push(entry);
    return { ok: true, data: { entry: this.toEntryResponse(entry), day: this.suggestionsDay(meeting.date, request.includeFuture) } };
  }

  async dismissSuggestion(uid: string, date: string, includeFuture?: boolean): Promise<ApiResponse<SuggestionsResponse>> {
    await delay(150);
    if (!this.mockMeetings.some(s => s.uid === uid && s.date === date)) {
      return { ok: false, error: 'Meeting not found in the calendar cache' };
    }
    this.mockDismissed.add(`${uid}:${date}`);
    return { ok: true, data: this.suggestionsDay(date, includeFuture) };
  }

  // A suggestion taken by a timer, as the daemon does it: a record with no
  // minutes and a running timer on it, or a running timer without a ticket;
  // the row is dismissed either way. The ticket is the learned one or the
  // one given in the feed.
  async startSuggestionTimer(uid: string, date: string, includeFuture?: boolean, ticket?: SuggestionTicket): Promise<ApiResponse<SuggestionTimerResponse>> {
    await delay(150);
    const suggestion = this.suggestionsDay(date, includeFuture).suggestions.find(s => s.uid === uid);
    if (!suggestion) return { ok: false, error: 'Suggestion not found for this uid and date' };
    if (!suggestion.suggestedTimer) {
      return { ok: false, error: 'No suggested timer: the suggestion is not ongoing, or its suggested timer is switched off' };
    }
    const description = suggestion.resolved?.description ?? suggestion.title;
    const task = ticket?.task || suggestion.resolved?.task;
    const activity = ticket?.activity || suggestion.resolved?.activity || 'Other';
    let entry: ManualEntry | null = null;
    if (task) {
      entry = {
        id: `m${this.mockEntrySeq++}`,
        task,
        minutes: 0,
        description,
        activity,
        createdAt: this.nextCreatedAt(),
        sourceRef: suggestionSourceRef(suggestion),
      };
      this.mockManualEntries.push(entry);
    }
    const timer = this.newMockTimer(entry ? entry.id : null, entry ? '' : description);
    if (!entry) timer.sourceRef = suggestionSourceRef(suggestion);
    this.runMockTimer(timer);
    this.mockDismissed.add(`${uid}:${date}`);
    return {
      ok: true,
      data: {
        ...this.mockTimersData(),
        timerId: timer.id,
        ...(entry ? { entry: this.toEntryResponse(entry) } : {}),
        day: this.suggestionsDay(date, includeFuture),
      },
    };
  }

  private suggestionsDay(date: string, includeFuture?: boolean): SuggestionsResponse {
    const suggestions = this.mockMeetings.filter(s =>
      s.date === date
      && (includeFuture || !s.upcoming)
      && !(s.isPrivate && this.mockCalendar.hidePrivate)
      && !this.mockDismissed.has(`${s.uid}:${s.date}`)
      && !this.mockMuted.some(m => m.uid === s.uid)
      && !this.mockManualEntries.some(e => e.sourceRef === suggestionSourceRef(s)))
      .map(s => (s.ongoing && this.mockSuggestedTimers[s.source] ? { ...s, suggestedTimer: true } : s))
      // The daemon's order — the feed places rows exactly as they arrive.
      .sort((a, b) => a.start.localeCompare(b.start) || a.uid.localeCompare(b.uid));
    return {
      date, state: SuggestionsDayState.Active, suggestions,
      // ATL-118 left unmapped → its candidate chip shows the bare key.
      issueSummaries: {
        'ATL-101': 'Team ceremonies & sync rituals',
        'ATL-205': 'Payments backlog refinement',
        'ATL-4512': '[DEV] Payment retry: dedupe idempotency keys',
      },
    };
  }

  async muteSuggestion(uid: string, date: string, days?: number, includeFuture?: boolean): Promise<ApiResponse<SuggestionsResponse>> {
    await delay(150);
    const meeting = this.mockMeetings.find(s => s.uid === uid);
    if (!meeting) return { ok: false, error: 'Meeting not found in the calendar cache' };
    this.mockMuted = [
      ...this.mockMuted.filter(m => m.uid !== uid),
      {
        uid,
        mutedAt: new Date().toISOString(),
        until: days ? new Date(Date.now() + days * 86_400_000).toISOString() : null,
        title: meeting.title,
      },
    ];
    return { ok: true, data: this.suggestionsDay(date, includeFuture) };
  }

  async getMutedSuggestions(): Promise<ApiResponse<SuggestionsMutedResponse>> {
    return { ok: true, data: { muted: [...this.mockMuted] } };
  }

  async unmuteSuggestion(uid: string): Promise<ApiResponse<SuggestionUnmuteResponse>> {
    await delay(150);
    this.mockMuted = this.mockMuted.filter(m => m.uid !== uid);
    return { ok: true, data: { uids: [uid] } };
  }

  async unmuteAllSuggestions(): Promise<ApiResponse<SuggestionUnmuteResponse>> {
    await delay(150);
    const uids = this.mockMuted.map(m => m.uid);
    this.mockMuted = [];
    return { ok: true, data: { uids } };
  }

  async getSettings(): Promise<ApiResponse<SettingsResponse>> {
    return {
      ok: true,
      data: {
        config: {
          repos: [...this.mockRepos],
          boundaryHour: this.mockBoundaryHour,
          timezone: this.mockTimezone,
          tracking: { projectKeys: [...this.mockTracking.projectKeys], branchOwners: [...this.mockTracking.branchOwners] },
          sensitivity: { default: this.mockSensitivity },
          search: { projectKeys: [...this.mockProjectKeys], knownProjects: this.mockKnownProjects.map(p => ({ ...p })) },
          activities: { values: [...this.mockActivityValues] },
          calendar: { ...this.mockCalendar },
          browser: this.mockBrowser,
          timer: { desktopWidget: this.mockDesktopWidget, suggested: { ...this.mockSuggestedTimers } },
          report: { roundingMinutes: this.mockRoundingMinutes },
        },
        secretsMeta: {
          jiraConfigured: this.mockJiraConfigured,
          tempoConfigured: this.mockTempoConfigured,
          calendarConfigured: this.mockCalendarConfigured,
        },
      },
    };
  }

  async updateSettings(patch: SettingsPatch): Promise<ApiResponse<unknown>> {
    await delay(200);
    if (patch.config) {
      if (patch.config.repos) this.mockRepos = [...patch.config.repos];
      if (patch.config.boundaryHour !== undefined) this.mockBoundaryHour = patch.config.boundaryHour;
      if (patch.config.timezone) this.mockTimezone = patch.config.timezone;
      if (patch.config.tracking) {
        this.mockTracking = {
          projectKeys: [...(patch.config.tracking.projectKeys ?? this.mockTracking.projectKeys)],
          branchOwners: [...(patch.config.tracking.branchOwners ?? this.mockTracking.branchOwners)],
        };
      }
      if (patch.config.sensitivity?.default) this.mockSensitivity = patch.config.sensitivity.default;
      if (patch.config.search?.projectKeys) this.mockProjectKeys = [...patch.config.search.projectKeys];
      if (patch.config.activities?.values) this.mockActivityValues = [...patch.config.activities.values];
      if (patch.config.calendar) {
        this.mockCalendar = {
          enabled: patch.config.calendar.enabled ?? this.mockCalendar.enabled,
          hidePrivate: patch.config.calendar.hidePrivate ?? this.mockCalendar.hidePrivate,
        };
      }
      if (patch.config.browser !== undefined) this.mockBrowser = patch.config.browser ?? null;
      if (patch.config.timer) {
        this.mockDesktopWidget = patch.config.timer.desktopWidget ?? this.mockDesktopWidget;
        this.mockSuggestedTimers = { ...this.mockSuggestedTimers, ...patch.config.timer.suggested };
      }
      if (patch.config.report) this.mockRoundingMinutes = patch.config.report.roundingMinutes;
    }
    if (patch.secrets) {
      if (patch.secrets.jiraEmail !== undefined) this.mockJiraEmail = patch.secrets.jiraEmail;
      if (patch.secrets.jiraBaseUrl !== undefined) this.mockJiraBaseUrl = patch.secrets.jiraBaseUrl;
      if (patch.secrets.jiraToken !== undefined) {
        this.mockJiraConfigured = patch.secrets.jiraToken.trim() !== '';
      }
      if (patch.secrets.tempoToken !== undefined) {
        this.mockTempoConfigured = patch.secrets.tempoToken.trim() !== '';
      }
      if (patch.secrets.calendarIcsUrl !== undefined) {
        this.mockCalendarConfigured = patch.secrets.calendarIcsUrl.trim() !== '';
        this.mockCalendarFetchedAt = new Date().toISOString();
      }
    }
    return { ok: true, data: {} };
  }

  async isDaemonInstalled(): Promise<boolean> {
    return true;
  }

  async getNodeVersion(): Promise<string | null> {
    return 'v22.11.0';
  }

  async installDaemon(): Promise<void> {
    await delay(600);
  }

  async getSetup(): Promise<ApiResponse<SetupResponse>> {
    const keys = this.mockTracking.projectKeys;
    return {
      ok: true,
      data: {
        configured: {
          jira: this.mockJiraConfigured,
          tempo: this.mockTempoConfigured,
          calendar: this.mockCalendarConfigured,
          repos: this.mockRepos.length > 0,
          tracking: keys.length > 0 && !(keys.length === 1 && keys[0] === 'PROJ'),
        },
        jiraBaseUrl: this.mockJiraBaseUrl,
        jiraEmail: this.mockJiraEmail,
        links: {
          jiraToken: 'https://id.atlassian.com/manage-profile/security/api-tokens',
          tempoToken: this.mockJiraBaseUrl
            ? `${this.mockJiraBaseUrl}/plugins/servlet/ac/io.tempo.jira/tempo-app#!/configuration/api-integration`
            : null,
          calendarSettings: 'https://outlook.office.com/calendar/options/calendar/sharedCalendars',
        },
      },
    };
  }

  async validateSetup(request: SetupValidateRequest): Promise<ApiResponse<SetupValidateResponse>> {
    await delay(700);
    const result: { jira?: SetupProbeResult; tempo?: SetupProbeResult } = {};
    // The literal token "bad" fails — lets the wizard's failed-check state
    // (red dot + blocked Continue) be walked in mock mode.
    if (request.jira) {
      const t = request.jira.token.trim();
      result.jira = t && t !== 'bad'
        ? { ok: true, displayName: 'Jane Doe' }
        : { ok: false, error: 'Authentication failed — check the token and email' };
    }
    if (request.tempo) {
      const t = request.tempo.token.trim();
      result.tempo = t && t !== 'bad'
        ? { ok: true }
        : { ok: false, error: 'Authentication failed — check the token' };
    }
    return { ok: true, data: result };
  }

  async getBrowsers(): Promise<ApiResponse<BrowsersResponse>> {
    return {
      ok: true,
      data: {
        browsers: [
          { name: 'Google Chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
          { name: 'Microsoft Edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
        ],
      },
    };
  }

  async openUrl(url: string): Promise<ApiResponse<OpenUrlResponse>> {
    console.log(`[mock] open ${url} via ${this.mockBrowser ?? 'system default'}`);
    return { ok: true, data: { opened: true, browser: this.mockBrowser } };
  }

  async addRepo(path: string): Promise<ApiResponse<AddRepoResponse>> {
    await delay(150);
    if (!path) return { ok: false, error: 'Missing path' };
    if (this.mockRepos.includes(path)) return { ok: false, error: 'Already added' };
    this.mockRepos.push(path);
    return { ok: true, data: { repos: [...this.mockRepos] } };
  }

  // A path ending in "projects" plays a root folder with three repos inside.
  async resolveRepos(paths: readonly string[]): Promise<ApiResponse<ResolveReposResponse>> {
    await delay(150);
    const isRoot = (path: string): boolean => /projects[\/]?$/i.test(path);
    const expanded = paths.flatMap(path => isRoot(path)
      ? ['api', 'web', 'tools'].map(name => `${path.replace(/[\/]$/, '')}/${name}`)
      : [path]);
    const repos = expanded.filter(path => !this.mockRepos.includes(path));
    return {
      ok: true,
      data: { repos, alreadyAdded: expanded.length - repos.length, scanned: paths.some(isRoot), truncated: false },
    };
  }

  async removeRepo(path: string): Promise<ApiResponse<AddRepoResponse>> {
    await delay(150);
    if (!this.mockRepos.includes(path)) return { ok: false, error: 'Not in list' };
    if (this.mockRepos.length === 1) return { ok: false, error: 'Cannot remove last repo' };
    this.mockRepos = this.mockRepos.filter(r => r !== path);
    return { ok: true, data: { repos: [...this.mockRepos] } };
  }

  async checkDaemonUpdate(): Promise<ApiResponse<UpdateCheckResponse>> {
    await delay(600);
    return { ok: true, data: { current: '0.6.0', latest: '0.6.1', updateAvailable: true } };
  }

  async applyDaemonUpdate(): Promise<ApiResponse<UpdateApplyResponse>> {
    await delay(1200);
    return { ok: true, data: { updating: true, target: '0.6.1', message: 'Installed v0.6.1 — daemon restarting' } };
  }

  async getAppVersion(): Promise<string> {
    return '0.0.0-mock';
  }

  async checkAppUpdate(): Promise<string | null> {
    await delay(600);
    return null; // mock: always up to date (no Tauri updater in browser)
  }
}

// ─── Mock activity types (mirrors daemon FALLBACK_ACTIVITIES) ─────────────

const MOCK_ACTIVITIES: ReadonlyArray<{ readonly value: string; readonly name: string }> = [
  { value: 'AutomationPerformanceTesting', name: 'Automation/Performance Testing' },
  { value: 'Bugfixing', name: 'Bugfixing' },
  { value: 'CodeReview', name: 'Code Review' },
  { value: 'CodeReviewFixes', name: 'Code Review Fixes' },
  { value: 'DesignAnalysis', name: 'Design/Analysis' },
  { value: 'Development', name: 'Development' },
  { value: 'EnvironmentSetup', name: 'Environment Setup' },
  { value: 'Estimation', name: 'Estimation' },
  { value: 'IntegrationTesting', name: 'Integration Testing' },
  { value: 'Merge', name: 'Merge' },
  { value: 'Other', name: 'Other' },
  { value: "QAlead'sactivities", name: "QA lead's activities" },
  { value: 'PM', name: 'PM' },
  { value: 'TechnicalControl', name: 'Technical Control' },
  { value: 'Testing', name: 'Testing' },
  { value: 'TestReview', name: 'Test Review' },
];

// ─── Mock month dataset ──────────────────────────────────────────────────
// Deterministic generator for any requested month: weekdays carry pushed
// 7-8h, the last few days before today are pending, one day is outdated.

const HOLIDAY_DAY = 6; // every mock month has one named holiday on the 6th

function mockIso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function mockDow(year: number, month: number, day: number): number {
  return new Date(year, month - 1, day).getDay(); // 0=Sun..6=Sat
}

function buildMockMonth(
  year: number,
  month: number,
  today: string,
  resolved: ReadonlyMap<string, ResolveSide> = new Map(),
): MonthResponse {
  const lastDay = new Date(year, month, 0).getDate();
  const from = mockIso(year, month, 1);
  const to = mockIso(year, month, lastDay);
  const days: MonthDaySummary[] = [];
  const totals = {
    claimedMs: 0, reportedSeconds: 0,
    daysWithData: 0, pendingDays: 0, outdatedDays: 0, pushedDays: 0,
  };
  let lastPushAt: string | null = null;

  for (let d = 1; d <= lastDay; d++) {
    const date = mockIso(year, month, d);
    const dow = mockDow(year, month, d);
    const isWeekend = dow === 0 || dow === 6;
    const empty = isWeekend || date > today || (d === HOLIDAY_DAY && d % 2 === 0);
    if (empty) {
      days.push({ date, dayType: null, status: MonthDayStatus.None, claimedMs: 0,
                  reportedSeconds: 0, taskCount: 0, tasks: [], pushedAt: null,
                  syncState: MonthSyncState.None, conflicts: [], sessions: [], entries: [] });
      continue;
    }

    // Recent days pending, one mid-month day outdated, the rest pushed.
    const age = daysBetween(date, today);
    const status = age <= 4 ? MonthDayStatus.Pending
      : (d === 9 ? MonthDayStatus.Outdated : MonthDayStatus.Pushed);
    const tasks: MonthDayTask[] = d % 3 === 0
      ? [
          { task: 'ATL-6781', seconds: 4.5 * 3600, kind: 'session', sessionCount: 2 },
          { task: 'ATL-6442', seconds: 2.25 * 3600, kind: 'session', sessionCount: 1 },
          { task: 'ATL-10', seconds: 900, kind: 'manual', sessionCount: 0,
            entryId: `mock-${date}-standup`, description: 'standup', activity: 'Other' },
        ]
      : [
          { task: 'ATL-6781', seconds: 7.5 * 3600, kind: 'session', sessionCount: 3 },
          { task: 'ATL-6892', seconds: 1800, kind: 'manual', sessionCount: 0,
            entryId: `mock-${date}-review`, description: 'review: saga retries', activity: 'CodeReview' },
        ];
    // v2: the outdated day's entry was edited on both sides — a conflict
    // until resolved; Tempo's side takes Tempo's version.
    const manualAt = tasks.findIndex(t => t.kind === 'manual');
    const edited = tasks[manualAt];
    const side = status === MonthDayStatus.Outdated ? resolved.get(`${date}|${edited.entryId}`) : undefined;
    const tempoVersion = { task: edited.task, date, seconds: edited.seconds + 900,
                           description: `${edited.description ?? ''} + retro`, activity: edited.activity ?? 'Other' };
    const conflicts: EntryConflict[] = status === MonthDayStatus.Outdated && !side
      ? [{ entryId: edited.entryId!, task: edited.task, kind: ConflictKind.Edited,
           fields: [ConflictField.Time, ConflictField.Description], tempo: tempoVersion }]
      : [];
    if (side === ResolveSide.Tempo) {
      tasks[manualAt] = { ...edited, seconds: tempoVersion.seconds, description: tempoVersion.description };
    }
    const syncState = date === today ? MonthSyncState.Tracking
      : conflicts.length > 0 ? MonthSyncState.Conflict
      : status === MonthDayStatus.Pushed || side === ResolveSide.Tempo ? MonthSyncState.Pushed
      : MonthSyncState.Unpushed;
    const manual = tasks.filter(t => t.kind === 'manual');

    const reportedSeconds = tasks.reduce((s, t) => s + t.seconds, 0);
    const pushedAt = status === MonthDayStatus.Pending ? null : `${date}T18:40:00.000Z`;

    days.push({
      date, dayType: 'workday', status,
      claimedMs: reportedSeconds * 1000 - 600_000,
      reportedSeconds,
      taskCount: new Set(tasks.map(t => t.task)).size,
      tasks, pushedAt,
      syncState, conflicts,
      sessions: tasks.filter(t => t.kind === 'session')
        .flatMap(t => Array.from({ length: t.sessionCount }, (_, i) => mockStoredSession(date, t.task, i, t.seconds * 1000 / t.sessionCount))),
      entries: manual.map(t => ({
        id: t.entryId!, task: t.task, minutes: t.seconds / 60,
        description: t.description ?? '', activity: t.activity ?? 'Other', createdAt: `${date}T12:00:00.000Z`,
      })),
    });

    totals.claimedMs += reportedSeconds * 1000 - 600_000;
    totals.reportedSeconds += reportedSeconds;
    totals.daysWithData++;
    if (status === MonthDayStatus.Pending) totals.pendingDays++;
    if (status === MonthDayStatus.Outdated) totals.outdatedDays++;
    if (status === MonthDayStatus.Pushed) totals.pushedDays++;
    if (pushedAt && (!lastPushAt || pushedAt > lastPushAt)) lastPushAt = pushedAt;
  }

  return {
    year, month, from, to, days, totals, lastPushAt,
    roundingMinutes: 15,
    issueSummaries: {
      'ATL-6781': 'Daily standup and team sync',
      'ATL-6442': 'Existing Transaction: reactive save for Policy Dictionaries',
      'ATL-6892': 'Saga retries: harden the outbox dispatcher',
      // ATL-10 left unmapped → its drawer row shows an empty name column
    },
  };
}

// A closed session as the daemon stores it — no live fields.
function mockStoredSession(date: string, task: string, index: number, durationMs: number): SessionDetail {
  const start = Date.parse(`${date}T${String(9 + index * 3).padStart(2, '0')}:00:00.000Z`);
  return {
    id: `mock-${date}-${task}-${index}`,
    repo: index % 2 === 0 ? 'D:/work/web-frontend' : 'D:/work/api-backend',
    task,
    branch: `${task}-jdoe-work`,
    state: 'active',
    startedAt: new Date(start).toISOString(),
    activatedAt: new Date(start + 60_000).toISOString(),
    lastSeenAt: new Date(start + 60_000 + durationMs).toISOString(),
    paused: false,
    pauseSource: null,
    effectiveDurationMs: durationMs,
    score: 0,
    normalizedScore: 0,
    pauseEtaMs: null,
    isLeader: false,
    sensitivity: SensitivityLevel.Normal,
    closedBy: 'idle_timeout',
    evidence: { commits: 2, reflogEvents: 3, linesAdded: 120, linesRemoved: 30, filesChanged: 6 },
    pauseCount: 0,
    totalPauseDurationMs: 0,
  };
}

function buildMockSchedule(year: number, month: number): ScheduleDay[] {
  const lastDay = new Date(year, month, 0).getDate();
  const days: ScheduleDay[] = [];
  for (let d = 1; d <= lastDay; d++) {
    const dow = mockDow(year, month, d);
    const isWeekend = dow === 0 || dow === 6;
    const isHoliday = d === HOLIDAY_DAY && !isWeekend;
    days.push({
      date: mockIso(year, month, d),
      requiredSeconds: isWeekend || isHoliday ? 0 : 8 * 3600,
      type: isHoliday ? 'HOLIDAY' : (isWeekend ? 'NON_WORKING_DAY' : 'WORKING_DAY'),
      holidayName: isHoliday ? 'National Holiday' : null,
    });
  }
  return days;
}

function daysBetween(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
