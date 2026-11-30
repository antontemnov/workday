// Mirrors the daemon HTTP API response types

export const EXPECTED_API_VERSION = 17;

export enum SensitivityLevel {
  Low = 'low',
  Normal = 'normal',
  Patient = 'patient',
}

export type SensitivityPill = SensitivityLevel | 'pause' | 'resume';

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  // Machine-readable discriminator (mirrors the daemon's ApiErrorCode) —
  // never string-match the error text.
  errorCode?: ApiErrorCode;
  apiVersion?: number;
}

export enum ApiErrorCode {
  JiraNotFound = 'jira-not-found',
  JiraNotConfigured = 'jira-not-configured',
}

export interface Evidence {
  commits: number;
  reflogEvents: number;
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
}

export interface SessionDetail {
  id: string;
  repo: string;
  task: string | null;
  branch: string;
  state: string;            // 'pending' | 'active'
  startedAt: string;
  activatedAt: string | null;
  lastSeenAt: string;
  paused: boolean;
  pauseSource: string | null;
  effectiveDurationMs: number;
  score: number;
  normalizedScore: number;
  // Time until auto-pause with no further activity; null unless accruing.
  pauseEtaMs: number | null;
  isLeader: boolean;
  sensitivity: SensitivityLevel;
  closedBy: string | null;
  evidence: Evidence;
  pauseCount: number;
  totalPauseDurationMs: number;
}

export interface ActiveInterval {
  readonly from: string;
  readonly to: string;
  readonly sessionId: string;
  readonly repo: string;
}

// Declared time on a task. Mirrors the daemon's ManualEntry. Standalone
// entries (via "Log") become their own Tempo worklogs; the manual added
// record (`added`) is the ticket's bare Development time — at most one per
// task per day, every bare Development add lands on it, and it folds into
// the session aggregate at push time. Given a description it becomes a
// standalone entry under the same id; a Development entry that loses its
// description goes back into it.
export interface ManualEntry {
  readonly id: string;
  readonly task: string;
  readonly minutes: number;
  readonly description: string;     // '' for manual added
  readonly activity: string;        // Tempo _Activity_ value, e.g. 'CodeReview'
  readonly createdAt: string;
  readonly added?: true;
  // Origin marker of an accepted suggestion: `meeting:<uid>:<date>` or
  // `review:<date>:<task>` — see suggestionSourceRef().
  readonly sourceRef?: string;
}

export interface TodayResponse {
  date: string;
  dayType: string;
  status: string;
  sessions: SessionDetail[];
  manualEntries: readonly ManualEntry[];
  totalEffectiveMs: number;
  signalCount: number;
  claimedMs: number;
  // Derived-only: earliest activatedAt across sessions (daemon-resolved).
  dayStart: string | null;
  activeIntervals: ActiveInterval[];
  downtimeMs?: number;
  // Ticket summaries (task key → Jira summary) for the day's tasks, cached
  // lookups only. A key is absent until its summary lands in the daemon cache.
  issueSummaries?: Readonly<Record<string, string>>;
  // The day's month is closed in Tempo: nothing is tracked or edited.
  // Absent on daemons < 0.54.1.
  monthClosed?: boolean;
  // Manual timers — today only. Absent on daemons < 0.56.0: no timers there.
  timers?: TimersResponse;
}

// ─── Manual timers (mirror the daemon's types) ───────────────────────────
//
// A timer is a source of time for a manual entry, not a record of its own.
// One counts at a time: a session or a timer.

export enum TimerState {
  Running = 'running',   // counts now
  Paused = 'paused',     // stopped by hand, or by a session on other work
}

// One row of the island / the widget.
export interface TimerView {
  readonly id: string;
  readonly state: TimerState;
  readonly entryId: string | null;
  readonly task: string | null;
  readonly activity: string | null;
  readonly added: boolean;         // feeds the ticket's manual added record
  readonly description: string;    // the entry's, or the no-ticket timer's own
  // What the row shows at `asOf`: the entry's whole time (typed + share), or
  // everything a no-ticket timer counted. A running one ticks on from there.
  readonly totalMs: number;        // the fed entry's whole time (typed + the timer's)
  readonly shareMs: number;        // the timer's own time — what its row shows and what Remove takes out
  readonly handMinutes: number;    // typed by hand; 0 for a no-ticket timer
  readonly hidden: boolean;
  readonly touchedAt: string;
  // A no-ticket timer grown from a suggestion: the suggestion's origin marker.
  // The record it gets with its ticket is the suggestion's record. Absent on
  // any other timer and on daemons that do not tell.
  readonly sourceRef?: string;
}

export type TimerCounting = 'session' | 'timer' | 'none';

// Array order = the order of the island's rows.
export interface TimersResponse {
  readonly date: string;
  readonly asOf: string;           // the moment totalMs / shareMs were taken at
  readonly counting: TimerCounting;
  readonly desktopWidget: boolean;
  readonly timers: readonly TimerView[];
}

// Answer of every timer action: the day's timers after it.
export interface TimerActionResponse extends TimersResponse {
  readonly timerId: string | null;         // null when the action took the timer away
  readonly entry?: ManualEntryResponse;    // bind / remove: the record after the action
  readonly removedMinutes?: number;        // remove
}

// task? → Log. `minutes` only when the form's number was changed.
export interface TimerBindInput {
  readonly task: string;
  readonly activity: string;
  readonly description: string;
  readonly minutes?: number;
}

export interface StatusResponse {
  running: boolean;
  pid: number;
  date: string;
  uptime: number;
  calendar?: CalendarFeedStatus;
  // Jira site root for /browse links. Absent on daemons < 0.41.0 or when
  // secrets have no Jira_BaseUrl — the "Open in browser" menu item hides.
  jiraBaseUrl?: string;
}

// ─── Calendar feed (meeting suggestions groundwork) ──────────────────────

export interface CalendarFeedStatus {
  readonly configured: boolean;
  readonly lastFetchAt: string | null;
  readonly lastError: string | null;
  readonly instanceCount: number;
}

export interface CalendarRefreshResponse {
  readonly fetchedAt: string;
  readonly instanceCount: number;
}

// ─── Meeting suggestions (derived on the daemon, never stored) ───────────

export enum SuggestionsDayState {
  Active = 'active',
  Pushed = 'pushed',   // day pushed to Tempo — suggestions silenced for good
}

// Ticket resolution learned from past accepts. `description` is present only
// when the user deviated from the default (= meeting title). Review rows are
// resolved by construction (ticket from the branch name) — level 'source'.
export interface SuggestionResolved {
  readonly task: string;
  readonly activity: string;
  readonly description?: string;
  // 'picked' — the ticket was given in the feed (the tray's own; the daemon never sends it).
  readonly level: 'series' | 'title' | 'source' | 'picked';
}

// One side of a titleKey conflict — never a generic top-N.
export interface SuggestionCandidate {
  readonly task: string;
  readonly activity: string;
  readonly lastUsedAt: string;
}

// Meetings: uid = ICS uid, title = published title, start/end = the slot.
// Reviews: uid = ticket key, title = the checked-out branch, start = end =
// checkout time, plannedMinutes = static default, always resolved ('source').
export interface Suggestion {
  readonly uid: string;
  readonly date: string;
  readonly title: string;
  readonly start: string;          // ISO UTC
  readonly end: string;            // ISO UTC
  readonly plannedMinutes: number;
  // Meeting: started, not ended yet. Review: its repo still sits on the
  // reviewed branch.
  readonly ongoing: boolean;
  readonly upcoming?: boolean;     // not started yet — all-day reads only
  // Ongoing today and its source's suggested timer is on: the row can be
  // taken by a timer. Absent on daemons without suggested timers.
  readonly suggestedTimer?: boolean;
  readonly isPrivate: boolean;
  readonly source: 'meeting' | 'review';
  readonly resolved?: SuggestionResolved;
  readonly candidates?: readonly SuggestionCandidate[];
}

/** The origin marker an accept writes into the entry — mirrors the daemon's
 *  namespaces: `meeting:<uid>:<date>` / `review:<date>:<task>`. */
export function suggestionSourceRef(s: Pick<Suggestion, 'uid' | 'date' | 'source'>): string {
  return s.source === 'review' ? `review:${s.date}:${s.uid}` : `meeting:${s.uid}:${s.date}`;
}

export interface SuggestionsResponse {
  readonly date: string;
  readonly state: SuggestionsDayState;
  readonly suggestions: readonly Suggestion[];
  // Jira summaries for resolved/candidate tasks — cached lookups only, same
  // contract as DayResponse.issueSummaries (misses fill in on a later poll).
  readonly issueSummaries?: Readonly<Record<string, string>>;
}

export interface SuggestionAcceptRequest {
  readonly uid: string;
  readonly date: string;
  readonly task?: string;          // default: resolved.task (error when neither)
  readonly minutes?: number;       // default: plannedMinutes (capped)
  readonly description?: string;   // default: resolved.description → title (empty for private)
  readonly activity?: string;      // default: resolved.activity → Other
  readonly includeFuture?: boolean; // the returned day is recomputed in the same mode
}

export interface SuggestionAcceptResponse {
  readonly entry: ManualEntryResponse;
  readonly day: SuggestionsResponse;
}

// A ticket given to a suggestion that came without one (task? in the feed).
// A timer that takes the suggestion sends it along. `activity` — what the
// pick itself says (a candidate's, a favorite's); absent → Other.
export interface SuggestionTicket {
  readonly task: string;
  readonly activity?: string;
}

// The suggestion was taken by a timer: the day's timers after it (`entry` —
// the record the timer feeds, absent when the suggestion had no ticket) and
// the day's suggestions without the row.
export interface SuggestionTimerResponse extends TimerActionResponse {
  readonly day: SuggestionsResponse;
}

// Muted series surface (the Settings panel + CLI). Title is the snapshot
// taken at mute time, falling back to the calendar cache, null otherwise.
export interface MutedSuggestionSeries {
  readonly uid: string;
  readonly mutedAt: string;
  readonly until: string | null;  // null → forever
  readonly title: string | null;
}

export interface SuggestionsMutedResponse {
  readonly muted: readonly MutedSuggestionSeries[];
}

export interface SuggestionUnmuteResponse {
  readonly uids: readonly string[];
}

export interface SensitivityResponse {
  repo: string | null;
  level: SensitivityLevel;
}

export interface SessionStopResponse {
  readonly id: string;
  readonly repo: string;
  readonly task: string | null;
  readonly effectiveDurationMs: number;
}

export interface SessionDeleteResponse {
  readonly id: string;
  readonly repo: string;
  readonly task: string | null;
  readonly effectiveDurationMs: number;
  readonly date: string;                 // day the session lived on (YYYY-MM-DD)
  readonly dayFileDeleted: boolean;
  readonly dayWasPushed: boolean;
}

// Whole tracked block of a ticket removed: sessions + session-born entries.
export interface TaskDeleteResponse {
  readonly task: string;
  readonly date: string;
  readonly deletedSessions: number;
  readonly deletedEntries: number;
  readonly removedMs: number;            // observed session time + manual adds
  readonly dayFileDeleted: boolean;
  readonly dayWasPushed: boolean;
}

export interface DaysResponse {
  readonly dates: readonly string[];
}

// ─── Manual entries ────────────────────────────────────────────────────────

// Tempo _Activity_ option — value is sent to Tempo, name is the display label.
export interface ActivityType {
  readonly value: string;   // e.g. 'CodeReview'
  readonly name: string;    // e.g. 'Code Review'
}

export interface ActivityTypesResponse {
  readonly key: string;                          // '_Activity_'
  readonly activities: readonly ActivityType[];  // full catalog — labels resolve from here
  readonly fromCache: boolean;                   // false when served from fallback
  // Configured picker allow-list; absent (older daemon) or empty = all.
  readonly allowed?: readonly string[];
}

// Mirrors the daemon's DEFAULT_ACTIVITY — the only activity that may carry
// an empty description (session-born entries and quiet dev logs).
export const DEVELOPMENT_ACTIVITY = 'Development';
// Mirrors the daemon's DEFAULT_MANUAL_ACTIVITY: what a suggestion is logged
// as while its series has no history.
export const DEFAULT_MANUAL_ACTIVITY = 'Other';

// Returned by POST /api/manual-entry and /api/manual-entry/update.
export interface ManualEntryResponse {
  readonly id: string;
  readonly task: string;
  readonly minutes: number;
  readonly description: string;
  readonly activity: string;
  // The ticket's manual added record: a bare Development add (or an edit
  // down to one) landed on it — `minutes` is the record's total.
  readonly added?: true;
  readonly date?: string;           // the entry's day
  readonly totalManualMinutes: number;
}

// Returned by POST /api/manual-added.
export interface ManualAddedResponse {
  readonly task: string;
  readonly minutes: number;              // the ticket's total after the set (0 = none)
  readonly entryId: string | null;       // the record's id, null when the ticket has none
  readonly date: string;
  readonly totalManualMinutes: number;
  readonly dayFileDeleted?: boolean;
}

// Returned by POST /api/manual-entry/delete.
export interface ManualEntryDeleteResponse {
  readonly id: string;
  readonly task: string;
  readonly minutes: number;
  readonly totalManualMinutes: number;
}

// Input for adding / editing a manual entry from the UI.
export interface ManualEntryInput {
  readonly task: string;
  readonly minutes: number;
  readonly description: string;
  readonly activity: string;
  readonly date?: string;           // YYYY-MM-DD, a past day (Timesheets ＋Log); omitted = the tracked day
}

export type ManualEntryPatch = Partial<Pick<ManualEntryInput, 'minutes' | 'description' | 'activity'>>;

// ─── Favorites (manual-entry templates) ────────────────────────────────────

// Mirrors the daemon's Favorite — a reusable log template shown as a chip in
// the log cloud. Day-independent; logging from one creates a plain ManualEntry
// (name → description).
export interface Favorite {
  readonly id: string;
  readonly name: string;        // chip label; becomes the entry description
  readonly task: string;
  readonly minutes: number;
  readonly activity: string;
  readonly createdAt: string;
}

/**
 * Favorite-name comparison key: case-insensitive, inner whitespace collapsed.
 * Template identity = task + this key + minutes; keep in sync with the
 * daemon's normalizeFavoriteName (src/core/favorites.ts).
 */
export function normalizeFavName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

export interface FavoritesResponse {
  readonly favorites: readonly Favorite[];
}

// Mutations echo the touched favorite plus the full list — one hop to refresh.
export interface FavoriteAddResponse {
  readonly added: Favorite;
  readonly favorites: readonly Favorite[];
}

export interface FavoriteRemoveResponse {
  readonly removed: Favorite;
  readonly favorites: readonly Favorite[];
}

// Input for adding a favorite (right-click on a logged row in the redesign).
export interface FavoriteInput {
  readonly name: string;
  readonly task: string;
  readonly minutes: number;
  readonly activity: string;
}

// ─── Jira search (log-cloud live fallback) ─────────────────────────────────

export interface JiraSearchHit {
  readonly key: string;      // e.g. 'ATL-6712'
  readonly summary: string;  // plain text
}

export interface JiraSearchResponse {
  readonly hits: readonly JiraSearchHit[];
}

// A Jira project shown in the search-scope picker (Settings).
export interface ProjectRef {
  readonly key: string;    // 'ATL'
  readonly name: string;   // 'Core Platform'
  readonly id: string;     // Jira numeric project id, as string
}

// GET /api/jira/projects (cached) and POST .../refresh (live fetch).
export interface JiraProjectsResponse {
  readonly projects: readonly ProjectRef[];
  readonly selected: readonly string[];   // configured allow-list (order = priority)
}

export interface SearchConfig {
  readonly projectKeys: readonly string[];
  readonly knownProjects: readonly ProjectRef[];
}

// Git-tracking scope: which projects' branches the daemon follows and which
// branch-owner names mark a branch as "mine" (strict delimiter-token match,
// case-insensitive; empty = every branch).
export interface TrackingConfig {
  readonly projectKeys: readonly string[];
  readonly branchOwners: readonly string[];
}

// Allow-list of Tempo _Activity_ values the UI pickers offer. Empty = all.
// The catalog itself comes from /api/activity-types (work-attributes cache).
export interface ActivityScopeConfig {
  readonly values: readonly string[];
}

// ─── Timesheets (month view) ─────────────────────────────────────────────
// Mirrors the daemon's month/push/Tempo-meta contract (src/core/types.ts).

// Sync state of a day vs Tempo, derived offline from the daily log alone:
// pending — has data, never pushed; outdated — pushed, then edited (Tempo
// holds a stale version, next push sends updates); pushed — in sync.
export enum MonthDayStatus {
  None = 'none',
  Pending = 'pending',
  Pushed = 'pushed',
  Outdated = 'outdated',
}

export type ReportEntryKind = 'session' | 'manual';

// Month-view line kinds: the push kinds plus 'foreign' — a Tempo-only
// worklog we do not own (created directly in Tempo). Read-only mirror rows.
export type MonthTaskKind = ReportEntryKind | 'foreign';

// One would-be Tempo worklog line: session aggregate (rounded, session-born
// entries folded in), a standalone manual entry, or a foreign Tempo row.
export interface MonthDayTask {
  readonly task: string;
  readonly seconds: number;
  readonly kind: MonthTaskKind;
  readonly sessionCount: number;   // 0 for manual/foreign kind
  // manual kind only — the edit/delete handle. Optional (additive field):
  // absent on older daemons → the row stays read-only.
  readonly entryId?: string;
  readonly description?: string;   // manual/foreign kind only
  readonly activity?: string;      // manual/foreign kind only
  readonly tempoWorklogId?: number; // foreign kind only — the import handle
}

export interface MonthDaySummary {
  readonly date: string;              // YYYY-MM-DD
  readonly dayType: string | null;    // null when the day has no data
  readonly status: MonthDayStatus;
  readonly claimedMs: number;         // raw local total (sessions + manual)
  readonly reportedSeconds: number;   // Σ tasks[].seconds — what push would send
  readonly taskCount: number;
  readonly tasks: readonly MonthDayTask[];
  readonly pushedAt: string | null;
  // Present only when the month has a Tempo snapshot: what exactly diverges
  // from Tempo, one human line per drift (empty array = verified parity).
  readonly drift?: readonly string[];
  // Timesheets v2 — the day's one word, its manual-entry conflicts and the
  // raw material of the day card. Absent on daemons < 0.52.0.
  readonly syncState?: MonthSyncState;
  readonly conflicts?: readonly EntryConflict[];
  readonly sessions?: readonly SessionDetail[];
  readonly entries?: readonly ManualEntry[];
}

// tracking — today with an open session; conflict — a manual entry changed
// in Tempo without us (both sides, or Tempo alone where no fast-forward
// applies) or deleted there; unpushed — the push would change Tempo;
// pushed — Tempo holds exactly what we have.
export enum MonthSyncState {
  None = 'none',
  Tracking = 'tracking',
  Conflict = 'conflict',
  Unpushed = 'unpushed',
  Pushed = 'pushed',
}

export enum ConflictField {
  Ticket = 'ticket',
  Date = 'date',
  Time = 'time',
  Activity = 'activity',
  Description = 'description',
}

// Moved to another ticket = a new worklog in Tempo, paired back to ours by
// the content of the last sync (Tempo recreates on a ticket change).
export enum ConflictKind {
  Edited = 'edited',
  Moved = 'moved',
  Ticket = 'ticket',
  Deleted = 'deleted',
}

// One side of a manual entry, as a worklog.
export interface WorklogVersion {
  readonly task: string;
  readonly date: string;
  readonly seconds: number;
  readonly description: string;
  readonly activity: string;
}

export interface EntryConflict {
  readonly entryId: string;
  readonly task: string;                        // the entry's local ticket
  readonly kind: ConflictKind;
  readonly fields: readonly ConflictField[];    // mine vs Tempo; empty when deleted
  readonly tempo: WorklogVersion | null;        // Tempo's current version, null = deleted
}

export interface MonthTotals {
  readonly claimedMs: number;
  readonly reportedSeconds: number;
  readonly daysWithData: number;
  readonly pendingDays: number;
  readonly outdatedDays: number;
  readonly pushedDays: number;
}

export interface MonthResponse {
  readonly year: number;
  readonly month: number;             // 1-12
  readonly from: string;              // YYYY-MM-DD, first day
  readonly to: string;                // YYYY-MM-DD, last day
  // Full calendar month, oldest first — days without data carry status 'none'.
  readonly days: readonly MonthDaySummary[];
  readonly totals: MonthTotals;
  readonly lastPushAt: string | null;
  // fetchedAt of the Tempo snapshot the statuses were derived from,
  // null/absent = no snapshot → statuses fall back to local pushed-flags.
  readonly syncedAt?: string | null;
  // Ticket summaries (task key → Jira summary) across the month's task lines,
  // cached lookups only. Absent on older daemons → the name column stays empty.
  readonly issueSummaries?: Readonly<Record<string, string>>;
  // Tracked time rounds to this block in Tempo. Absent on daemons < 0.52.0.
  readonly roundingMinutes?: number;
}

// POST /api/tempo-sync — refresh the month's Tempo snapshot on demand.
export interface TempoSyncResponse {
  readonly month: string;          // YYYY-MM
  readonly syncedAt: string;       // snapshot fetchedAt ('' when a closed month has none)
  readonly worklogCount: number;
  // Timesheets v2 (absent on daemons < 0.52.0) — every read of Tempo is a
  // sync: worklogs created there without us are adopted (these, one per new
  // entry), changes made only there are taken (fast-forward), lost ownership
  // is restored (linked).
  readonly adopted?: readonly AdoptedEntry[];
  readonly fastForwarded?: number;
  readonly linked?: number;
  readonly conflicts?: number;     // manual-entry conflicts left in the month
  // A month closed in Tempo is never read nor written.
  readonly skipped?: 'closed';
}

export interface AdoptedEntry {
  readonly date: string;
  readonly task: string;
  readonly entryId: string;
  readonly tempoWorklogId: number;
}

export enum ResolveSide {
  Mine = 'mine',
  Tempo = 'tempo',
}

// POST /api/tempo/resolve — one conflict, one side. Where the entry lives
// afterwards: Tempo's side can move it to another day or ticket (a new
// entry id), or delete it (entryIdAfter null).
export interface TempoResolveResponse {
  readonly date: string;
  readonly entryId: string;
  readonly side: ResolveSide;
  readonly kind: ConflictKind;
  readonly dateAfter: string;
  readonly taskAfter: string;
  readonly entryIdAfter: string | null;
}

// POST /api/tempo-import — adopt foreign worklogs into local manual entries
// with ownership (mirror pull). One item per targeted worklog.
export interface TempoImportRequest {
  readonly year?: number;
  readonly month?: number;
  readonly date?: string;                    // only worklogs on this day
  readonly worklogIds?: readonly number[];   // only these worklogs
}

export interface TempoImportItem {
  readonly tempoWorklogId: number;
  readonly date: string;
  readonly task: string;
  readonly seconds: number;
  readonly entryId?: string;       // created ManualEntry id (success only)
  readonly error?: string;         // failure reason; absent = imported
}

export interface TempoImportResponse {
  readonly month: string;          // YYYY-MM
  readonly syncedAt: string;       // import re-fetches the snapshot first
  readonly imported: number;
  readonly failed: number;
  readonly items: readonly TempoImportItem[];
}

// ─── Tempo month meta (schedule / approvals proxies) ─────────────────────

// Why the Tempo-side data is missing — the UI degrades silently on any of
// these (no gauge, no holidays, no period pill).
export type TempoMetaUnavailableReason = 'no-token' | 'scope' | 'error';

export interface ScheduleDay {
  readonly date: string;
  readonly requiredSeconds: number;
  // WORKING_DAY | NON_WORKING_DAY | HOLIDAY | HOLIDAY_AND_NON_WORKING_DAY
  readonly type: string;
  readonly holidayName: string | null;
}

export interface TempoScheduleResponse {
  readonly available: boolean;
  readonly reason?: TempoMetaUnavailableReason;
  readonly days: readonly ScheduleDay[];
  readonly requiredSecondsTotal: number;
  readonly fromCache: boolean;
}

export interface TempoApprovalResponse {
  readonly available: boolean;
  readonly reason?: TempoMetaUnavailableReason;
  readonly period: { readonly from: string; readonly to: string } | null;
  readonly statusKey: string | null;        // OPEN | IN_REVIEW | APPROVED | REJECTED
  // Nothing in the month changes, here or in Tempo (the daemon refuses every
  // edit). Absent on daemons < 0.52.0.
  readonly closed?: boolean;
  // When the closing status was set (submit, approval). Absent on daemons < 0.54.0.
  readonly closedAt?: string | null;
  readonly requiredSeconds: number | null;
  readonly timeSpentSeconds: number | null; // Tempo-side logged total
  readonly canSubmit: boolean;
  readonly fromCache: boolean;
}

// A month of the year balance, Tempo's numbers. A closed month counts as it
// was submitted: Tempo recounts a past norm from today's holiday scheme.
export interface TempoBalanceMonth {
  readonly month: string;                   // YYYY-MM
  readonly statusKey: string | null;
  readonly requiredSeconds: number;
  readonly timeSpentSeconds: number;
}

// The year's months before the current one (daemon >= 0.55.0); the current
// month is the tab's own gap.
export interface TempoBalanceResponse {
  readonly available: boolean;
  readonly reason?: TempoMetaUnavailableReason;
  readonly year: number;
  readonly months: readonly TempoBalanceMonth[];
  readonly balanceSeconds: number;          // Σ (timeSpent − required)
  readonly fromCache: boolean;
}

// ─── Push to Tempo ───────────────────────────────────────────────────────

export type PushActionType = 'create' | 'update' | 'delete' | 'skip' | 'error';

export interface PushPlanEntry {
  readonly date: string;
  readonly task: string;
  readonly targetSeconds: number;
  readonly action: PushActionType;
  readonly detail: string;
  readonly kind: ReportEntryKind;
  readonly conflict?: boolean;     // worklog edited/removed on the Tempo side since our push
}

export interface PushResult {
  readonly posted: number;
  readonly updated: number;
  readonly deleted: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface PushResponse {
  readonly dryRun: boolean;
  readonly plan: readonly PushPlanEntry[];
  readonly result?: PushResult;
  // Commit push refused: the plan contains conflict entries (edited in Tempo
  // since our push) and force was not set. Nothing was executed.
  readonly blockedByConflicts?: boolean;
  // Timesheets v2 (daemon ≥ 0.52.0) — a commit push reads Tempo first (a
  // sync). When that read adopted worklogs created there without us, nothing
  // is sent: they are shown before any push. Adopted by the read after a push
  // = new rows that appeared meanwhile, the push itself went out.
  readonly blockedByAdoption?: boolean;
  readonly adopted?: readonly AdoptedEntry[];
  // Worklogs that did not go, with Tempo's own words (or the plan's reason).
  readonly failures?: readonly PushFailure[];
}

export interface PushFailure {
  readonly date: string;
  readonly task: string;
  readonly kind: ReportEntryKind;
  readonly entryId?: string;
  readonly action: PushActionType;
  readonly reason: string;
}

// ─── Notifications (desktop toasts) ──────────────────────────────────────
// Mirror of the daemon's notification types. Lifecycle per id:
// pending → delivered (tray acked 'shown') → consumed ('opened'/'hidden');
// GET /api/notifications serves only pending items.

export type NotificationStatus = 'pending' | 'delivered' | 'consumed';

export type NotificationAckAction = 'shown' | 'opened' | 'hidden';

export interface NotificationAction {
  readonly id: string;
  readonly label: string;
  // Tray view the action navigates to ('day' | 'sheet' | 'set').
  readonly view?: string;
}

export interface NotificationItem {
  readonly id: string;
  readonly kind: string;
  readonly createdAt: string;
  readonly title: string;
  readonly body: string;
  // Sticky toasts stay on screen until acted on (no auto-hide).
  readonly sticky: boolean;
  readonly actions: readonly NotificationAction[];
}

export interface NotificationsResponse {
  readonly notifications: readonly NotificationItem[];
}

export interface NotificationAckResponse {
  readonly id: string;
  readonly status: NotificationStatus;
}

// ─── Settings ────────────────────────────────────────────────────────────

// Subset of AppConfig the UI exposes — keeps the surface small for MVP.
export interface SettingsConfigSubset {
  readonly repos: readonly string[];
  readonly boundaryHour: number;
  readonly timezone: string;
  readonly tracking: TrackingConfig;
  readonly sensitivity: {
    readonly default: SensitivityLevel;
  };
  // Optional so an older daemon (no search config) doesn't break the type;
  // the UI reads it defensively (projectKeys ?? []).
  readonly search?: SearchConfig;
  // Optional for the same reason — absent on older daemons.
  readonly activities?: ActivityScopeConfig;
  // Absent on daemons < 0.32.0 — the Settings calendar block hides itself.
  readonly calendar?: {
    readonly enabled: boolean;
    readonly hidePrivate: boolean;
  };
  // Browser exe for /api/open links, null = system default. Absent on
  // daemons < 0.42.0 — the Settings row hides itself.
  readonly browser?: string | null;
  // Manual timer settings. Absent on daemons < 0.56.0.
  readonly timer?: TimerSettings;
  // Timesheet rounding. Absent on daemons < 0.57.0 — the Settings row hides.
  readonly report?: ReportSettings;
}

// Counted time (sessions, timers) goes to Tempo in blocks of this many
// minutes; 0 = no rounding, exact minutes.
export interface ReportSettings {
  readonly roundingMinutes: number;
}

export interface TimerSettings {
  readonly desktopWidget: boolean;
  // Absent on daemons without suggested timers — the Settings rows hide.
  readonly suggested?: SuggestedTimerSettings;
}

// Suggested timer, per suggestion source: a live suggestion stands among the
// widget's timers and can be taken by a timer. Both off by default.
export interface SuggestedTimerSettings {
  readonly meeting: boolean;
  readonly review: boolean;
}

// GET /api/settings returns config + metadata about which secrets are set
// (never the raw token values). Editing a token = POST a new value.
export interface SettingsResponse {
  readonly config: SettingsConfigSubset;
  readonly secretsMeta: {
    readonly jiraConfigured: boolean;
    readonly tempoConfigured: boolean;
    // The ICS feed URL is itself the secret. Absent on daemons < 0.32.0.
    readonly calendarConfigured?: boolean;
  };
  readonly daemonVersion?: string;
}

export interface UpdateCheckResponse {
  readonly current: string;
  readonly latest: string;
  readonly updateAvailable: boolean;
}

export interface UpdateApplyResponse {
  readonly updating: boolean;
  readonly target: string;
  readonly message: string;
}

// A patch names only what it changes — the daemon lays it over what it has.
// The timer block is patched field by field: a switch never sends the state
// of its neighbours.
export type SettingsConfigPatch = Omit<Partial<SettingsConfigSubset>, 'timer'> & { readonly timer?: TimerSettingsPatch };

export interface TimerSettingsPatch {
  readonly desktopWidget?: boolean;
  readonly suggested?: Partial<SuggestedTimerSettings>;
}

export interface SettingsPatch {
  readonly config?: SettingsConfigPatch;
  readonly secrets?: {
    // Identity fields — accepted by daemons >= 0.43.0 (setup wizard).
    readonly jiraEmail?: string;
    readonly jiraBaseUrl?: string;
    readonly jiraToken?: string;
    readonly tempoToken?: string;
    readonly calendarIcsUrl?: string;
  };
}

// POST /api/repo and /api/repo/remove both return the new repos list.
export interface AddRepoResponse {
  readonly repos: readonly string[];
}

// POST /api/repo/resolve — picked folders expanded to addable repos: a repo
// stays itself, any other folder is scanned for repos inside.
export interface ResolveReposResponse {
  readonly repos: readonly string[];
  readonly alreadyAdded: number;
  readonly scanned: boolean;
  readonly truncated: boolean;
}

// ─── Setup (first-run wizard) ──────────────────────────────────────────────

export interface SetupLinks {
  readonly jiraToken: string;
  // null until a Jira base URL is known — the Tempo config page lives on the
  // user's own Atlassian site.
  readonly tempoToken: string | null;
  readonly calendarSettings: string;
}

export interface SetupConfigured {
  readonly jira: boolean;
  readonly tempo: boolean;
  readonly calendar: boolean;
  readonly repos: boolean;
  readonly tracking: boolean;
}

// GET /api/setup — wizard status + resolved token-page links. Absent on
// daemons < 0.43.0 (404 → the wizard shows its daemon-update hint).
export interface SetupResponse {
  readonly configured: SetupConfigured;
  readonly jiraBaseUrl: string;
  readonly jiraEmail: string;
  readonly links: SetupLinks;
}

// POST /api/setup/validate — live credential probes, nothing persisted.
export interface SetupValidateRequest {
  readonly jira?: { readonly baseUrl: string; readonly email: string; readonly token: string };
  readonly tempo?: { readonly token: string };
}

export interface SetupProbeResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly displayName?: string;
}

export interface SetupValidateResponse {
  readonly jira?: SetupProbeResult;
  readonly tempo?: SetupProbeResult;
}

// ─── Browsers (link opening) ───────────────────────────────────────────────

export interface BrowserInfo {
  readonly name: string;   // registry display name, e.g. "Microsoft Edge"
  readonly path: string;   // full exe path
}

// GET /api/browsers — installed browsers (Windows registry; empty elsewhere).
export interface BrowsersResponse {
  readonly browsers: readonly BrowserInfo[];
}

// POST /api/open {url} — opens in config.browser, or the system default.
export interface OpenUrlResponse {
  readonly opened: boolean;
  readonly browser: string | null;
}
