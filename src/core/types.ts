// ─── Config ──────────────────────────────────────────────────────────────

export interface AppConfig {
  readonly repos: readonly string[];
  // 0-23, hour when the working day rolls over (04 = night work before
  // 04:00 belongs to the previous day). Date attribution + budget window.
  readonly boundaryHour: number;
  readonly timezone: string;        // IANA timezone, e.g. "Europe/Moscow"
  readonly tracking: TrackingConfig;
  readonly genericBranches: readonly string[];
  readonly session: SessionConfig;
  readonly report: ReportConfig;
  readonly workDays: readonly number[];
  readonly holidays: readonly string[];
  readonly apiPort: number;
  sensitivity: SensitivityConfig;
  // Default branch to compute merge-base against — what the PR is opened from.
  // Resolved at session level by SessionTracker through GitTracker's cache:
  //   defaultBranches[basename] || defaultBranches[fullPath] || defaultBranch
  //   ?? `git symbolic-ref refs/remotes/origin/HEAD`
  //   ?? fallback ('main' / 'master' / 'develop' — first that exists)
  // When nothing resolves, merge-base advancement is disabled and the older
  // per-session baseSha logic takes over.
  readonly defaultBranch?: string;
  readonly defaultBranches?: Readonly<Record<string, string>>;
  readonly search: SearchConfig;
  readonly activities: ActivityScopeConfig;
  readonly notifications: NotificationsConfig;
  readonly calendar: CalendarConfig;
  // Full path to the browser exe that /api/open spawns for links.
  // null/absent → system default browser. Windows-only feature (the
  // enumeration is registry-based); harmless elsewhere.
  readonly browser?: string | null;
  readonly timer: TimerConfig;
}

// ─── Manual timer config ─────────────────────────────────────────────────

export interface TimerConfig {
  // The tray shows the day's timers in a small window on the desktop, on
  // top of other windows. Default true.
  readonly desktopWidget: boolean;
  readonly suggested: SuggestedTimerConfig;
}

// Suggested timer, per suggestion source: a live suggestion stands among the
// widget's timers and can be taken by a timer. Both default false.
export interface SuggestedTimerConfig {
  readonly meeting: boolean;
  readonly review: boolean;
}

// ─── Git tracking scope ──────────────────────────────────────────────────

export interface TrackingConfig {
  // Jira project keys whose branches/commits the daemon follows — the branch
  // task regex is derived from this list (`(?:ATL|CNF)-\d+`). Non-empty.
  // Independent from search.projectKeys (what the issue search offers).
  readonly projectKeys: readonly string[];
  // Branch-owner names that mark a branch as "mine". A branch matches when
  // one of these appears as an exact delimiter-separated token sequence in
  // the branch name (case-insensitive): "atemnov" matches
  // "ATL-1-atemnov-fix" but NOT "ATL-1-atemnova-fix". Empty = every branch
  // is tracked.
  readonly branchOwners: readonly string[];
}

// ─── Jira search ─────────────────────────────────────────────────────────

// A Jira project as shown in the search-scope picker.
export interface ProjectRef {
  readonly key: string;   // "ATL"
  readonly name: string;  // "Core Platform"
  readonly id: string;    // Jira numeric project id, as string
}

export interface SearchConfig {
  // Allow-list of project keys the search is scoped to; list order = ranking
  // priority. Empty → no project scope (all accessible projects, legacy).
  readonly projectKeys: readonly string[];
  // Cached Jira project catalog for the settings picker — refreshed on demand,
  // never consulted by the search itself.
  readonly knownProjects: readonly ProjectRef[];
}

// ─── Activity scope ──────────────────────────────────────────────────────

export interface ActivityScopeConfig {
  // Allow-list of Tempo _Activity_ values the UI pickers (log / edit forms)
  // offer. Empty → all known activities. Display of existing entries and the
  // push are never filtered — this scopes what can be picked, not what exists.
  // The catalog itself lives in the work-attributes cache, not here.
  readonly values: readonly string[];
}

// ─── Calendar config ─────────────────────────────────────────────────────

export interface CalendarConfig {
  // Master switch for the Outlook ICS feed collector. The feed also needs
  // secrets.Calendar_IcsUrl — absent URL means not configured regardless.
  readonly enabled: boolean;
  // Hide CLASS:PRIVATE meetings from suggestions entirely. Default false:
  // private meetings are offered with an empty description prefill instead.
  readonly hidePrivate: boolean;
}

// ─── Notifications config ────────────────────────────────────────────────

export interface NotificationsConfig {
  readonly timesheetReminder: TimesheetReminderConfig;
}

export interface TimesheetReminderConfig {
  readonly enabled: boolean;
  // 0-23, delivery window opens at this wall-clock hour on the last working
  // day of the month and stays open until the month ends.
  readonly notifyHour: number;
}

// ─── Sensitivity ────────────────────────────────────────────────────────

export enum SensitivityLevel {
  Low = 'low',
  Normal = 'normal',
  Patient = 'patient',
}

export interface SensitivityConfig {
  default: SensitivityLevel;
}

export interface SessionConfig {
  readonly diffPollSeconds: number;
  readonly signalDeduplicationSeconds: number;
  readonly dayBoundaryCheckSeconds: number;
  readonly reflogCount: number;
  // Auto-close a session after this many hours of continuous idle pause
  // (honest trimmed end). 0 disables — sessions then hang until rollover.
  readonly idleCloseHours: number;
}

// A stretch of months that keeps the block it was reported with.
export interface RoundingPeriod {
  readonly before: string;          // YYYY-MM, exclusive
  readonly roundingMinutes: number;
}

export interface ReportConfig {
  // Counted time (sessions, timers) goes out in blocks of this many minutes:
  // 15 = quarter-hour, 30 = half-hour, 0 = no rounding (whole minutes).
  readonly roundingMinutes: number;
  // A change of the block covers its own month and later; the months before
  // it stay as they were sent. Oldest first.
  readonly earlier?: readonly RoundingPeriod[];
}

export interface Secrets {
  // Legacy — branch ownership now lives in config.tracking.branchOwners;
  // kept only so old secrets.json files still parse (seed for migration).
  readonly Developer?: string;
  readonly Jira_Email: string;
  readonly Jira_BaseUrl: string;
  readonly Jira_Token: string;
  readonly Tempo_Token: string;
  // Outlook published-calendar ICS URL (the token in the path IS the secret).
  readonly Calendar_IcsUrl?: string;
}

// ─── Pause ──────────────────────────────────────────────────────────────

export enum PauseSource {
  Manual = 'manual',
  IdleTimeout = 'idle_timeout',
  Superseded = 'superseded',
}

export interface Pause {
  readonly from: string;
  to: string | null;           // null = currently paused
  readonly source: PauseSource;
}

// ─── Session state machine ───────────────────────────────────────────────

export enum SessionState {
  Pending = 'pending',
  Active = 'active',
}

export enum ClosedBy {
  CheckoutOtherTask = 'checkout_other_task',
  DayBoundary = 'day_boundary',
  DaemonStop = 'daemon_stop',
  DaemonCrash = 'daemon_crash',
  ManualStop = 'manual_stop',
  IdleTimeout = 'idle_timeout',
  // The month was closed in Tempo (timesheet submitted) — cut at that moment.
  MonthClosed = 'month_closed',
  // Legacy — never produced since budget v2; kept so old day files still read.
  BudgetExhausted = 'budget_exhausted',
}

// ─── Manual Entry ─────────────────────────────────────────────────────────

// Declared time on a task. Two kinds:
// - standalone (via "Log" / `workday log`): meeting, review, planning —
//   becomes its own Tempo worklog;
// - manual added (`added`): the ticket's bare Development time, no
//   description. At most ONE per task per day — every bare Development add
//   lands on it. Its minutes fold into the task's session aggregate worklog
//   at push time. Only the minutes are editable.
export interface ManualEntry {
  readonly id: string;
  readonly task: string;          // any Jira key (PROJECT-NUMBER), e.g. ATL-10
  minutes: number;                // > 0, max MAX_ENTRY_MINUTES
  description: string;            // → worklog.description ('' for manual added)
  activity: string;              // Tempo _Activity_ value, e.g. 'CodeReview'
  readonly createdAt: string;     // ISO timestamp
  readonly added?: true;
  // Legacy (pre-`added`) per-session marker of the same kind. Read as `added`
  // everywhere; collapseAddedEntries rewrites it away.
  readonly sourceSessionId?: string;
  // Origin marker for accepted suggestions, namespaced: `meeting:<uid>:<date>`
  // or `review:<date>:<task>`. Origin marker only — never followed,
  // dangling is harmless. An entry carrying it always stays standalone
  // (never folds into manual added). Its presence in a day log is what
  // marks the suggestion covered (accept is derived, never stored).
  readonly sourceRef?: string;
}

// Reusable manual-entry template ("favorite"). Day-independent — lives in
// WORKDAY_HOME/favorites.json, never inside daily logs. Logging from a
// favorite creates a plain standalone ManualEntry (name → description).
export interface Favorite {
  readonly id: string;
  readonly name: string;          // chip label; becomes the entry description
  readonly task: string;          // any Jira key (PROJECT-NUMBER), e.g. ATL-10
  readonly minutes: number;       // default duration, > 0, max MAX_ENTRY_MINUTES
  readonly activity: string;      // Tempo _Activity_ value, e.g. 'CodeReview'
  readonly createdAt: string;     // ISO timestamp
}

// ─── Manual timer ────────────────────────────────────────────────────────
//
// A timer is a source of time for a ManualEntry, not a record of its own:
// it adds whole minutes to the entry it feeds and keeps its own share apart.
// One counts at a time — a session or a timer.

export enum TimerState {
  Running = 'running',   // counts now
  Paused = 'paused',     // stopped by hand, or by a session on other work
}

// One stretch of counting; an open one is counting now.
export interface TimerSpan {
  readonly from: string;
  to: string | null;
  // A number smaller than the timer's time was typed into the entry: this
  // stretch was cut off and is no longer part of the timer's time.
  off?: true;
}

export interface Timer {
  readonly id: string;
  entryId: string | null;      // the ManualEntry it feeds; null = no ticket
  description: string;         // no-ticket timer only — a fed entry has its own
  state: TimerState;
  spans: TimerSpan[];
  // Whole minutes of the share already inside the entry's minutes. Typed by
  // hand = entry.minutes − creditedMinutes.
  creditedMinutes: number;
  lastSeenAt: string;          // last tick it was alive — where sleep and crash cut it
  touchedAt: string;           // last start / pause by hand
  hidden?: true;               // taken off the desktop widget (paused only)
  // A no-ticket timer grown from a suggestion: the suggestion's origin marker
  // (ManualEntry.sourceRef). It moves to the record the timer gets with its
  // ticket.
  sourceRef?: string;
  readonly createdAt: string;
}

// A timer as the API shows it: one row of the island / the widget.
export interface TimerView {
  readonly id: string;
  readonly state: TimerState;
  readonly entryId: string | null;
  readonly task: string | null;
  readonly activity: string | null;
  readonly added: boolean;         // feeds the ticket's manual added record
  readonly description: string;    // the entry's, or the no-ticket timer's own
  // The fed entry's whole time at `asOf` (typed + the timer's), or everything
  // a no-ticket timer counted.
  readonly totalMs: number;
  // The timer's own time at `asOf` — what its row shows and what Remove takes
  // out. A running one ticks on from there.
  readonly shareMs: number;
  readonly handMinutes: number;    // typed by hand; 0 for a no-ticket timer
  readonly hidden: boolean;
  readonly touchedAt: string;
  // A no-ticket timer grown from a suggestion (Timer.sourceRef); absent otherwise.
  readonly sourceRef?: string;
}

export type TimerCounting = 'session' | 'timer' | 'none';

// GET /api/timers, and the `timers` field of the Day data. Array order =
// the order of the island's rows.
export interface TimersResponse {
  readonly date: string;
  readonly asOf: string;           // the moment totalMs / shareMs were taken at
  readonly counting: TimerCounting;
  readonly desktopWidget: boolean; // config.timer.desktopWidget
  readonly timers: readonly TimerView[];
}

// Answer of every timer action: the day's timers after it.
export interface TimerActionResponse extends TimersResponse {
  // The timer the action left behind; null when it is gone (delete, cancel, remove).
  readonly timerId: string | null;
  // bind / remove, describe and delete of a timer with a ticket: the record
  // after the action. Absent after a delete that took the record along.
  readonly entry?: ManualEntryResponse;
  // remove / delete: minutes the timer took with it.
  readonly removedMinutes?: number;
}

// ─── Calendar instances (meeting suggestions) ────────────────────────────
//
// Flat materialization of the Outlook ICS feed inside the expansion window:
// recurring series are expanded to individual instances, overrides applied.
// The cache stores FACTS unfiltered (Free/Tentative/all-day included) — the
// suggestions layer applies its own entry filters on read.

export interface CalendarInstance {
  // VEVENT UID — shared by every instance of a recurring series (series key
  // for learning/mute); unique per event otherwise.
  readonly uid: string;
  // Working date the instance belongs to (boundaryHour attribution, same as
  // sessions) — the day-feed key and half of the dismiss key `uid:date`.
  readonly date: string;
  readonly start: string;       // ISO UTC
  readonly end: string;         // ISO UTC
  readonly title: string;       // SUMMARY, unescaped
  readonly busyStatus: string;  // X-MICROSOFT-CDO-BUSYSTATUS: BUSY|TENTATIVE|FREE|OOF|…
  readonly allDay: boolean;
  readonly cancelled: boolean;  // STATUS:CANCELLED
  readonly recurring: boolean;
  readonly isPrivate?: boolean; // CLASS:PRIVATE ("Private appointment")
  // Vanished from the feed after its DTEND had already passed — kept as a
  // happened fact (DTEND reconciliation). Feed regains authority the moment
  // the same uid+date reappears.
  readonly frozen?: boolean;
}

/** data/calendar-cache.json — atomic write, daemon is the only writer. */
export interface CalendarCache {
  readonly fetchedAt: string;   // last successful feed fetch, ISO
  readonly instances: readonly CalendarInstance[];
}

// ─── Evidence & Sessions ─────────────────────────────────────────────────

// Mutable accumulator — fields incremented during session lifecycle
export interface Evidence {
  commits: number;
  reflogEvents: number;
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
}

export interface Session {
  readonly id: string;
  readonly repo: string;
  readonly task: string | null;
  readonly branch: string;
  state: SessionState;
  startedAt: string;
  activatedAt: string | null;
  lastSeenAt: string;
  closedBy: ClosedBy | null;
  evidence: Evidence;
  pauses: Pause[];
  // Commit SHA captured at session open (or copied from a prior session
  // on the same repo+task today). Only used as the evidence base on repos
  // where no default branch resolves (fallback mode): evidence is then
  // `git diff baseSha` / `git rev-list baseSha..HEAD`. Null until the
  // first poll fills it in.
  baseSha: string | null;
  // Merge-base against the resolved default branch as of the last tick.
  // Informational — evidence is computed against the *fresh* merge-base
  // each tick, so rebases / upstream pulls can't inflate it.
  mergeBaseSha: string | null;
  // Fallback mode only (no commit ledger): branch totals (diff vs
  // merge-base) captured at session open. Evidence lines/files = current
  // branch totals − this baseline, ratcheted down when totals drop below
  // it, restarted at every re-anchoring with the counters so far folded
  // into evidenceCarry. Null until the first merge-base tick. In ledger
  // mode the lines come from the ledger instead (see uncommittedBaseline).
  evidenceBaseline: EvidenceBaseline | null;
  // Ledger mode: uncommitted diff vs HEAD the branch already carried when
  // the session opened, ratcheted down as it gets committed or reverted.
  // Line evidence = session commits' lines (ledger) + uncommitted beyond
  // this. Null until the first ledger tick / in fallback mode.
  uncommittedBaseline: EvidenceBaseline | null;
  // Line evidence accumulated under earlier anchors of this session. Every
  // re-anchoring (merge-base move, rebase, reset, own work merged upstream)
  // folds the current counters in here and restarts the baseline at the new
  // branch totals — upstream lines pulled in by a rebase never count, lines
  // merged away never vanish. Null on old logs (= zero).
  evidenceCarry: EvidenceBaseline | null;
  // Branch commit count (`rev-list merge-base..HEAD`) seen on the previous
  // tick. Fallback only (repos where the branch reflog is unavailable):
  // evidence.commits then accumulates only positive jumps of this counter.
  lastBranchCommits: number | null;
  // Commit ledger — exact per-commit accounting replayed from the branch
  // reflog. When present, evidence.commits is derived from it and the
  // positive-jump fallback is skipped. Null on old logs / fallback repos.
  ledger: CommitLedgerState | null;
  // Mode picked for this session only. Null (absent on old logs) = the
  // current sensitivity.default.
  sensitivity: SensitivityLevel | null;
}

// Mutable — ratcheted down in place when branch totals drop below it.
export interface EvidenceBaseline {
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
}

// ─── Signals ─────────────────────────────────────────────────────────────

export enum SignalType {
  DiffDynamics = 'diff_dynamics',
  Commit = 'commit',
  Checkout = 'checkout',
}

export interface DiffDynamicsSignal {
  readonly ts: number;
  readonly type: SignalType.DiffDynamics;
  readonly repo: string;
  readonly delta: { readonly added: number; readonly removed: number; readonly untracked?: number };
  // Per-file churn line-equivalents behind the signal (absent in logs written
  // before 0.50.1). Flat totals with real churn = rewrite-in-place; the number
  // is what tells a genuine 0/0/0 tick from a re-anchoring at review time.
  readonly magnitude?: number;
}

export interface CommitSignal {
  readonly ts: number;
  readonly type: SignalType.Commit;
  readonly repo: string;
  readonly task: string | null;
}

export interface CheckoutSignal {
  readonly ts: number;
  readonly type: SignalType.Checkout;
  readonly repo: string;
  readonly task: string | null;
}

export type Signal = DiffDynamicsSignal | CommitSignal | CheckoutSignal;

// ─── Daily Log ───────────────────────────────────────────────────────────

export enum DayStatus {
  Draft = 'draft',
  Confirmed = 'confirmed',
  Pushed = 'pushed',
}

export enum DayType {
  Workday = 'workday',
  Weekend = 'weekend',
  Holiday = 'holiday',
}

// Observed checkout onto a colleague's ticket branch (task key matches, no
// branch-owner match) — the fact behind a review suggestion. Append-only
// journal deduped by task per day: repeated checkouts, other branches of the
// same ticket, or other repos change nothing. Frozen at observation time;
// accept/dismiss never touch it (they live in manualEntries / dismissed state).
export interface ReviewCheckout {
  readonly task: string;
  readonly ts: number;            // reflog timestamp of the day's first checkout
  readonly branch: string;
  readonly repo: string;
}

export interface DailyLog {
  readonly date: string;
  status: DayStatus;
  dayType: DayType;
  sessions: Session[];
  signals: Signal[];
  manualEntries: ManualEntry[];
  reviewCheckouts?: ReviewCheckout[];
  // Array order = the order the timers joined the day. On a finished day a
  // timer without an entry is unlinked time.
  timers?: Timer[];
  pushedAt: string | null;
}

// ─── Git Snapshot (runtime, not persisted) ───────────────────────────────

export interface GitSnapshot {
  readonly branch: string;
  // Ref the churn map is anchored at: the fresh merge-base, else the
  // session's sticky baseSha, else null (plain worktree diff). Churn is
  // comparable between ticks only under the same anchor — a fetch that lets
  // the default branch absorb this branch's ancestry moves the merge-base and
  // re-anchors the whole map without a single edit (the 2026-09-22 phantom).
  readonly evidenceBase: string | null;
  readonly trackedLines: { readonly added: number; readonly removed: number };
  readonly trackedFileCount: number;
  readonly untrackedCount: number;
  readonly timestamp: number;
  // Per-file churn state used to measure real activity volume between ticks.
  // Sourced from the evidence diff (committed + staged + worktree vs the
  // fresh merge-base) plus untracked files read from disk — the plain
  // worktree numstat is blind to committed chunks and brand-new files.
  readonly churnFiles: ReadonlyMap<string, ChurnFile>;
}

// Per-file diff numbers + content fingerprint. hash is null when the file
// wasn't hashed this tick (numbers moved — no need) or couldn't be read.
export interface ChurnFile {
  readonly added: number;
  readonly removed: number;
  readonly hash: string | null;
}

export interface GitDelta {
  readonly addedDelta: number;
  readonly removedDelta: number;
  readonly untrackedDelta: number;
  readonly hasDynamics: boolean;
  // Line-equivalent of real churn this tick: per-file |Δadded|+|Δremoved|
  // (cross-file netting impossible), files entering the diff count whole,
  // flat files with a changed content hash count IN_PLACE_CHURN_LINES.
  readonly magnitude: number;
}

// ─── Commit ledger ───────────────────────────────────────────────────────
//
// Exact per-commit accounting that survives history rewrites. Instead of
// sampling `rev-list --count` every 30s (which coalesces commit+squash into
// a net number), the branch reflog — a complete journal of every branch-tip
// move — is replayed transition-by-transition through a ledger of commit
// identities. See docs/commit-accounting.md.

/** Immutable metadata of a single commit, readable even for unreachable SHAs. */
/** Line totals of a diff: added / removed / files touched. */
export interface LineStats {
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly filesChanged: number;
}

export interface CommitMeta {
  readonly sha: string;
  readonly tree: string;
  readonly parentCount: number;
  readonly authorEmail: string;
  readonly authorTs: number;    // unix seconds
  readonly committerTs: number; // unix seconds
  readonly lines: LineStats;    // numstat vs the first parent
}

/** One branch-tip move taken from the branch reflog (old → new). */
export interface BranchTransition {
  readonly ts: number; // reflog entry timestamp, unix seconds
  // Commits that left the branch and are NOT reachable from the default
  // branch (commits merged upstream are deliberately absent — they survive).
  readonly removedShas: readonly string[];
  // Commits that entered the branch and are NOT reachable from the default
  // branch, parent-first order.
  readonly added: readonly CommitMeta[];
}

/** Resume position in the branch reflog: newest processed entry. */
export interface ReflogPointer {
  readonly sha: string;
  readonly ts: number; // unix seconds
}

/** One commit tracked by the ledger. Mutable — flags flip as history moves. */
export interface LedgerCommit {
  readonly sha: string;
  readonly tree: string;
  readonly authorEmail: string;
  readonly authorTs: number;
  readonly committerTs: number;
  // Created within this session (directly or inherited through rewrites).
  // Seeded pre-session commits and commits made while the daemon was down
  // are false — the counter is strictly bounded by the session's lifetime.
  readonly sessionCreated: boolean;
  // Lines attributable to this session inside this commit: own numstat for
  // a commit the session made (or amended / rebased), the sum over the
  // absorbed chain for a squash, zero for pre-session and merge commits.
  readonly sessionLines: LineStats;
  // Still exists: reachable from the branch tip or merged into the default
  // branch. Squashed/dropped/reset-away commits flip to false.
  live: boolean;
  // Monotonic id of the ledger transition that removed this commit — squash
  // detection matches a new commit's tree against a chain removed together.
  removedAtSeq: number | null;
  // SHA of the rewrite that absorbed this commit (amend/squash/rebase pick).
  // Absorbed commits are out of the matching pool; cleared on resurrect.
  absorbedBy: string | null;
}

/** Persisted per-session ledger state. */
export interface CommitLedgerState {
  commits: LedgerCommit[];
  pointer: ReflogPointer | null;
  // Monotonic transition counter — source of LedgerCommit.removedAtSeq.
  seq: number;
}

/**
 * Per-repo ledger context passed into the poll — mirrors baseShas. Tells the
 * collector whether to seed a fresh ledger (no open session yet) or collect
 * reflog transitions since the stored pointer.
 */
export interface LedgerQuery {
  readonly branch: string;
  readonly pointer: ReflogPointer | null;
  // SHAs already known to the ledger — used by resync to restore live flags.
  readonly knownShas: readonly string[];
}

export type LedgerUpdate =
  // Fresh ledger: every commit currently on the branch (vs merge-base).
  // Seeded commits are pre-session — the counter starts at zero.
  | { readonly kind: 'seed'; readonly commits: readonly CommitMeta[]; readonly pointer: ReflogPointer | null }
  // Normal tick: branch-reflog transitions since the stored pointer.
  | { readonly kind: 'transitions'; readonly transitions: readonly BranchTransition[]; readonly pointer: ReflogPointer | null }
  // Pointer fell out of the reflog window (long daemon downtime) — rebuild
  // live flags from the current branch state instead of replaying.
  | { readonly kind: 'resync'; readonly liveShas: readonly string[]; readonly mergedShas: readonly string[]; readonly unknownCommits: readonly CommitMeta[]; readonly pointer: ReflogPointer | null };

// ─── Reflog ──────────────────────────────────────────────────────────────

export type ReflogEntryType = 'commit' | 'checkout' | 'reset' | 'rebase' | 'other';

export interface ReflogEntry {
  readonly ts: number;
  readonly type: ReflogEntryType;
  readonly message: string;
}

// ─── Git collector I/O ───────────────────────────────────────────────────

export interface RawGitOutput {
  readonly branch: string;
  readonly currentHead: string;
  readonly diffNumstat: string;
  // `git diff HEAD --numstat` — worktree + index vs HEAD (uncommitted work).
  readonly diffHeadNumstat: string;
  readonly statusPorcelain: string;
  readonly reflog: string;
  // `git ls-files --others --exclude-standard` — untracked files, one per line.
  readonly untrackedFiles: string;
  // Populated only when baseSha is passed to GitClient.fetchRepoState().
  readonly diffSinceBase?: string;
  readonly commitsSinceBase?: string;
  // Branch re-read after the batch finished. Differs from `branch` when a
  // checkout raced the batch — the tick then mixes two branches and is dropped.
  readonly branchAfter: string;
}

/**
 * Branch totals vs an evidence base — what a PR/MR diff would show.
 * Computed each tick from `git diff <base> --numstat` and
 * `git rev-list <base>..HEAD --count`. The base is the fresh merge-base
 * with the default branch (preferred, rebase-stable) or the session's
 * sticky baseSha (fallback) — see PollResult.evidenceBasis.
 */
export interface EvidenceSnapshot {
  readonly commits: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly filesChanged: number;
}

// How the evidence snapshot was computed: vs the fresh merge-base with the
// default branch (rebase-stable branch totals), or vs the sticky session
// baseSha (fallback when no default branch resolves).
export type EvidenceBasis = 'merge_base' | 'base_sha';

export interface PollResult {
  readonly repoPath: string;
  readonly branch: string;
  readonly task: string | null;
  readonly snapshot: GitSnapshot;
  readonly delta: GitDelta;
  readonly newReflogEntries: ReflogEntry[];
  readonly currentHead: string;
  // null when no evidence base was available at poll time (no merge-base
  // resolved AND no session baseSha known yet).
  readonly evidenceSnapshot: EvidenceSnapshot | null;
  // null when evidenceSnapshot is null.
  readonly evidenceBasis: EvidenceBasis | null;
  // Fresh `merge-base(HEAD, default branch)` for this tick. Null when no
  // default branch resolves.
  readonly mergeBaseSha: string | null;
  // The churn map and evidence diff were re-anchored this tick: the branch
  // changed, the merge-base moved, or git itself moved the tip (rebase,
  // reset, merge, cherry-pick, pull — any non-commit reflog entry). Such a
  // tick carries no dynamics and never seeds a baseline from the previous
  // snapshot; an open session carries its line evidence across it.
  readonly reanchored: boolean;
  // Previous tick's evidence snapshot (merge-base basis, same branch only —
  // null when the branch changed this tick or no prior merge-base tick
  // exists). Seeds a newborn candidate's baseline so the birth burst counts.
  readonly prevEvidenceSnapshot: EvidenceSnapshot | null;
  // Uncommitted work: worktree + index vs HEAD. Anchor-free — a rebase moves
  // HEAD but not the diff against it. Ledger-mode line evidence = session
  // commits' lines + this beyond the session's uncommitted baseline.
  readonly uncommitted: LineStats;
  // Previous tick's uncommitted totals (same branch, not re-anchored) —
  // seeds a newborn candidate's uncommitted baseline so the birth burst
  // counts (A-3 for the ledger-mode line path).
  readonly prevUncommitted: LineStats | null;
  // Commit-ledger input for this tick: seed / reflog transitions / resync.
  // Null when the branch reflog (or a merge-base) is unavailable — the
  // session then falls back to the positive-jump commit counter.
  readonly ledgerUpdate: LedgerUpdate | null;
  // Ledger transitions for the branch the repo just left — present only
  // when the open session's branch differs from the current one and the
  // task changed. Applied to that session before it closes, so a commit
  // made right before the checkout (same tick) stays with the session that
  // made it instead of seeding the next session as its own work.
  readonly farewellLedgerUpdate: LedgerUpdate | null;
  // Checkouts onto foreign ticket branches seen in the reflog window — ALL
  // parsed entries, not only new ones: the daily-log dedup by (task, date)
  // makes re-reporting idempotent, so same-day facts survive daemon restarts.
  readonly foreignCheckouts: readonly ForeignCheckout[];
}

// A reflog checkout onto a colleague's ticket branch, as seen by GitTracker.
// SessionTracker filters these to the current working date and records them
// into the daily log as ReviewCheckout facts.
export interface ForeignCheckout {
  readonly ts: number;
  readonly task: string;
  readonly branch: string;
}

// ─── Daemon runtime state (per repo, not persisted) ─────────────────────

export interface RepoTracker {
  currentBranch: string | null;
  currentTask: string | null;
  previousSnapshot: GitSnapshot | null;
  lastReflogTs: number;
  // Evidence snapshot of the previous tick (merge-base basis only). Used to
  // seed a newborn candidate's baseline so the birth burst is counted.
  // Nulled on branch change — a baseline from another branch would count the
  // whole branch diff as today's work (the forbidden v0.4.3 bug class).
  prevEvidenceSnapshot: EvidenceSnapshot | null;
  // Previous tick's uncommitted totals — A-3 seed for the ledger line path.
  prevUncommitted: LineStats | null;
  // Untracked paths listed on the previous tick. A path enters the churn map
  // only when it is listed twice in a row — build artifacts that appear and
  // vanish inside one tick never register as activity.
  previousUntracked: ReadonlySet<string> | null;
}

// Live view of a configured repo sitting on a task branch with no session —
// source for synthetic "watching" cards in the HTTP API.
export interface WatchingRepo {
  readonly repoName: string;
  readonly branch: string;
  readonly task: string;
}

// ─── HTTP API ───────────────────────────────────────────────────────────

export interface ApiResponse<T = unknown> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: string;
  // Machine-readable discriminator for errors the tray reacts to
  // differently — never string-match the error text.
  readonly errorCode?: ApiErrorCode;
  readonly apiVersion?: number;
}

export enum ApiErrorCode {
  JiraNotFound = 'jira-not-found',
  JiraNotConfigured = 'jira-not-configured',
}

export interface StatusResponse {
  readonly running: boolean;
  readonly pid: number;
  readonly version: string;
  readonly date: string;
  readonly uptime: number;
  readonly openSessions: readonly SessionSummary[];
  readonly calendar?: CalendarFeedStatus;
  // Jira site root — lets the tray build /browse links. Absent when
  // secrets.json has no Jira_BaseUrl.
  readonly jiraBaseUrl?: string;
}

export interface CalendarFeedStatus {
  // enabled in config AND secrets.Calendar_IcsUrl present
  readonly configured: boolean;
  readonly lastFetchAt: string | null;  // last successful fetch (cache.fetchedAt)
  readonly lastError: string | null;    // last attempt's failure, null when ok
  readonly instanceCount: number;
}

export interface CalendarRefreshResponse {
  readonly fetchedAt: string;
  readonly instanceCount: number;
}

// ─── Meeting suggestions (derived, never stored) ─────────────────────────
//
// A suggestion = a cached calendar instance that passed the entry filters
// and is neither covered (a ManualEntry with its sourceRef exists in the
// day log) nor dismissed (suggestions-state.json). Recomputed on every read.

export enum SuggestionsDayState {
  Active = 'active',
  // The day was pushed to Tempo at least once (log.pushedAt) — suggestions
  // are silenced for good; later drift/edits never resurrect them.
  Pushed = 'pushed',
}

// Ticket resolution learned from past accepts. `description` is present only
// when the user deviated from the default (= meeting title) — an absent value
// means "prefill the live title". Review rows are resolved by construction
// (the ticket comes from the branch name) — level 'source', nothing learned.
export interface SuggestionResolved {
  readonly task: string;
  readonly activity: string;
  readonly description?: string;
  readonly level: 'series' | 'title' | 'source';
}

// One side of a titleKey conflict — candidates materialize an ambiguity
// (same normalized title, different tickets), never a generic top-N.
export interface SuggestionCandidate {
  readonly task: string;
  readonly activity: string;
  readonly lastUsedAt: string;
}

// One suggestion row. Meetings: uid = ICS uid, title = published title,
// start/end = the scheduled slot. Reviews: uid = the ticket key, title = the
// checked-out branch, start = end = the checkout timestamp, plannedMinutes =
// the static review default, always resolved (level 'source').
export interface Suggestion {
  readonly uid: string;
  readonly date: string;
  readonly title: string;          // as published (Outlook masks private titles itself)
  readonly start: string;          // ISO UTC
  readonly end: string;            // ISO UTC
  readonly plannedMinutes: number; // DTEND − DTSTART; accept may override
  // Meeting: started but DTEND not reached yet. Review: its repo still sits
  // on the reviewed branch.
  readonly ongoing: boolean;
  readonly upcoming?: boolean;     // not started yet — all-day reads only
  // Ongoing today and its source's suggested timer is on: the row can be
  // taken by a timer (POST /api/suggestions/timer).
  readonly suggestedTimer?: boolean;
  readonly isPrivate: boolean;
  readonly source: 'meeting' | 'review';
  readonly resolved?: SuggestionResolved;
  readonly candidates?: readonly SuggestionCandidate[];
}

export interface SuggestionsResponse {
  readonly date: string;
  readonly state: SuggestionsDayState;
  readonly suggestions: readonly Suggestion[];
  // Jira summaries for every resolved/candidate task on the rows — cached
  // lookups only, same contract as DayResponse.issueSummaries (a miss
  // triggers a background backfill and fills in on a later poll).
  readonly issueSummaries?: Readonly<Record<string, string>>;
}

export interface SuggestionAcceptResponse {
  readonly entry: ManualEntryResponse;
  readonly day: SuggestionsResponse;
}

// POST /api/suggestions/timer — the suggestion was taken by a timer: the
// day's timers after it (`entry` — the record the timer feeds, absent when
// the suggestion had no ticket) and the day's suggestions without the row.
export interface SuggestionTimerResponse extends TimerActionResponse {
  readonly day: SuggestionsResponse;
}

// Muted series surface (CLI + the Settings panel). Title is the snapshot
// taken at mute time, falling back to the calendar cache, null otherwise.
export interface SuggestionsMutedResponse {
  readonly muted: readonly {
    readonly uid: string;
    readonly mutedAt: string;
    readonly until: string | null;  // null → forever
    readonly title: string | null;
  }[];
}

export interface SuggestionUnmuteResponse {
  readonly uids: readonly string[];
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

export interface SessionSummary {
  readonly id: string;
  readonly repo: string;
  readonly task: string | null;
  readonly branch: string;
  readonly state: string;
  readonly startedAt: string;
  readonly activatedAt: string | null;
  readonly lastSeenAt: string;
  readonly paused: boolean;
  readonly pauseSource: string | null;
  readonly effectiveDurationMs: number;
  readonly score: number;
  readonly normalizedScore: number;
  // Time until auto-pause with no further activity; null unless the
  // session is accruing (active, unpaused, stamina left).
  readonly pauseEtaMs: number | null;
  readonly isLeader: boolean;
  readonly sensitivity: SensitivityLevel;
}

export interface ActiveInterval {
  readonly from: string; // ISO timestamp
  readonly to: string;   // ISO timestamp
  readonly sessionId: string;
  readonly repo: string;
}

export interface TodayResponse {
  readonly date: string;
  readonly dayType: string;
  readonly status: string;
  readonly sessions: readonly SessionDetail[];
  readonly manualEntries: readonly ManualEntry[];
  readonly totalEffectiveMs: number;
  readonly signalCount: number;
  readonly claimedMs: number;
  // Derived-only: earliest activatedAt across sessions (null until first
  // confirmed work). Presentation label, consumed by no algorithm.
  readonly dayStart: string | null;
  readonly activeIntervals: readonly ActiveInterval[];
  // Time when no session was active (union of work intervals subtracted from full span).
  readonly downtimeMs: number;
  // Ticket summaries (task key → Jira summary) for the day's tasks, cached
  // lookups only. Display-only; a key is absent when its summary isn't cached
  // yet (a background fill pulls it in for the next poll).
  readonly issueSummaries?: Readonly<Record<string, string>>;
  // The day's month is closed in Tempo: nothing is tracked or edited.
  readonly monthClosed?: boolean;
  // Manual timers — today only; absent on a past day.
  readonly timers?: TimersResponse;
}

export interface SessionDetail extends SessionSummary {
  readonly closedBy: string | null;
  readonly evidence: Evidence;
  readonly pauseCount: number;
  readonly totalPauseDurationMs: number;
}

export interface PauseResponse {
  readonly paused: readonly string[];
}

export interface ResumeResponse {
  readonly resumed: readonly string[];
}

export interface StopResponse {
  readonly message: string;
}

export interface SensitivityResponse {
  readonly repo: string | null;
  readonly level: SensitivityLevel;
}

// An open session closed by the user's Stop (ClosedBy.ManualStop).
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
  // Day lost its last confirmed fact — the file was removed (storage invariant).
  readonly dayFileDeleted: boolean;
  // Day was already pushed to Tempo — the next push re-syncs the remote.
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

export interface ManualEntryResponse {
  readonly id: string;
  readonly task: string;
  readonly minutes: number;
  readonly description: string;
  readonly activity: string;
  // The ticket's manual added record: a bare Development add (or an edit
  // down to one) landed on it — `minutes` is the record's total.
  readonly added?: true;
  readonly date: string;                 // day the entry lives on (YYYY-MM-DD)
  readonly totalManualMinutes: number;   // sum of all manual entries that day
}

export interface ManualAddedResponse {
  readonly task: string;
  readonly minutes: number;              // the ticket's manual added total after the set (0 = none)
  readonly entryId: string | null;       // the record's id, null when the ticket has none
  readonly date: string;                 // day the record lives on (YYYY-MM-DD)
  readonly totalManualMinutes: number;   // sum of all manual entries that day
  // Past-day removal took the day's last fact — file deleted (storage invariant).
  readonly dayFileDeleted?: boolean;
}

export interface ManualEntryDeleteResponse {
  readonly id: string;
  readonly task: string;
  readonly minutes: number;
  readonly date: string;                 // day the entry lived on (YYYY-MM-DD)
  readonly totalManualMinutes: number;   // sum after the delete
  // Past-day delete removed the day's last fact — file deleted (storage invariant).
  readonly dayFileDeleted?: boolean;
}

export interface FavoritesResponse {
  readonly favorites: readonly Favorite[];
}

// Mutations echo the touched favorite plus the full list — the tray refreshes
// its chip cloud in one hop, no follow-up GET.
export interface FavoriteAddResponse {
  readonly added: Favorite;
  readonly favorites: readonly Favorite[];
}

export interface FavoriteRemoveResponse {
  readonly removed: Favorite;
  readonly favorites: readonly Favorite[];
}

// One hit of the live Jira search (log-cloud fallback when favorites don't
// match). Plain text only — picker HTML highlighting is stripped.
export interface JiraSearchHit {
  readonly key: string;      // e.g. 'ATL-6712'
  readonly summary: string;
}

export interface JiraSearchResponse {
  readonly hits: readonly JiraSearchHit[];
}

// GET /api/jira/projects (cached catalog) and POST .../refresh (live fetch).
export interface JiraProjectsResponse {
  readonly projects: readonly ProjectRef[];   // catalog for the search-scope picker
  readonly selected: readonly string[];         // configured allow-list (order = priority)
}

export interface ActivityType {
  readonly value: string;   // Tempo _Activity_ value, e.g. 'CodeReview'
  readonly name: string;    // display label, e.g. 'Code Review'
}

export interface ActivityTypesResponse {
  readonly key: string;                          // '_Activity_'
  readonly activities: readonly ActivityType[];  // full catalog — labels resolve from here
  readonly fromCache: boolean;                   // false when served from fallback
  // Configured allow-list (activities.values) for the UI pickers. Absent or
  // empty = no scope, everything is offered.
  readonly allowed?: readonly string[];
}

export interface DaysResponse {
  // YYYY-MM-DD, descending (newest first). Includes only days with sessions.
  readonly dates: readonly string[];
}

// ─── Month (timesheets tab) ─────────────────────────────────────────────

// Sync state of a day vs Tempo, derived offline from the daily log alone:
// pending — has data, never pushed; outdated — pushed, then edited (Tempo
// holds a stale version, next push sends updates); pushed — in sync.
export enum MonthDayStatus {
  None = 'none',
  Pending = 'pending',
  Pushed = 'pushed',
  Outdated = 'outdated',
}

// One would-be Tempo worklog line: session aggregate (rounded, session-born
// entries folded in) or a standalone manual entry.
// Month-view line kinds: the push kinds plus 'foreign' — a Tempo-only
// worklog we do not own (created directly in Tempo). Read-only mirror rows.
export type MonthTaskKind = ReportEntryKind | 'foreign';

export interface MonthDayTask {
  readonly task: string;
  readonly seconds: number;
  readonly kind: MonthTaskKind;
  readonly sessionCount: number;   // 0 for manual/foreign kind
  readonly entryId?: string;       // manual kind only — the edit/delete handle
  readonly description?: string;   // manual/foreign kind only
  readonly activity?: string;      // manual/foreign kind only
  readonly tempoWorklogId?: number; // foreign kind only — the import handle
}

export interface MonthDaySummary {
  readonly date: string;
  readonly dayType: string | null;    // null when the day has no data
  readonly status: MonthDayStatus;
  readonly claimedMs: number;         // raw local total (sessions + manual)
  readonly reportedSeconds: number;   // Σ tasks[].seconds — what push would send
  readonly taskCount: number;         // unique task keys
  readonly tasks: readonly MonthDayTask[];
  readonly pushedAt: string | null;
  // Present only when the month has a Tempo snapshot: what exactly diverges
  // from Tempo, one human line per drift (empty array = verified parity).
  readonly drift?: readonly string[];
  // Timesheets v2: the day's one word, its manual-entry conflicts and the
  // raw material of the day card. `status` above stays for older trays.
  readonly syncState: MonthSyncState;
  readonly conflicts: readonly EntryConflict[];
  readonly sessions: readonly SessionDetail[];
  readonly entries: readonly ManualEntry[];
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
  readonly lastPushAt: string | null; // max pushedAt across the month
  // fetchedAt of the Tempo snapshot the statuses were derived from,
  // null = no snapshot → statuses fall back to local pushed-flags.
  readonly syncedAt?: string | null;
  // Ticket summaries (task key → Jira summary) across the month's task lines,
  // cached lookups only — same contract as DayResponse.issueSummaries.
  readonly issueSummaries?: Readonly<Record<string, string>>;
  // Tracked time rounds to this block in Tempo (config.report).
  readonly roundingMinutes: number;
}

// ─── Tempo month meta (schedule / approvals proxies) ────────────────────

// Why the Tempo-side data is missing. UI degrades silently on any of these:
// no-token — Tempo/Jira not configured; scope — token lacks the required
// scope (schemes:view / approvals:view); error — network/API failure.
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
  readonly closed: boolean;                 // nothing in the month changes, here or in Tempo
  readonly closedAt?: string | null;        // when the closing status was set (submit, approval)
  readonly requiredSeconds: number | null;
  readonly timeSpentSeconds: number | null; // Tempo-side logged total
  readonly canSubmit: boolean;              // actions.submit present (v2 groundwork)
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

// The year's months before the current one; the current month is the
// caller's (local data).
export interface TempoBalanceResponse {
  readonly available: boolean;
  readonly reason?: TempoMetaUnavailableReason;
  readonly year: number;
  readonly months: readonly TempoBalanceMonth[];
  readonly balanceSeconds: number;          // Σ (timeSpent − required)
  readonly fromCache: boolean;
}

// ─── Notifications (desktop toasts) ─────────────────────────────────────
//
// The daemon is the source of truth: rules produce NotificationItems, the
// tray polls GET /api/notifications and toasts them when the user is present.
// Lifecycle per id: pending → delivered (tray acked 'shown', at-most-once
// guarantee) → consumed ('opened'/'hidden'). Only pending items are served.

export enum NotificationStatus {
  Pending = 'pending',
  Delivered = 'delivered',
  Consumed = 'consumed',
}

export type NotificationAckAction = 'shown' | 'opened' | 'hidden';

export interface NotificationAction {
  readonly id: string;
  readonly label: string;
  // Tray view the action navigates to ('day' | 'sheet' | 'set').
  readonly view?: string;
}

export interface NotificationItem {
  readonly id: string;             // rule-scoped, e.g. "timesheet-push:2026-07"
  readonly kind: string;
  readonly createdAt: string;
  readonly title: string;
  readonly body: string;
  // Sticky toasts stay on screen until acted on (no auto-hide).
  readonly sticky: boolean;
  readonly actions: readonly NotificationAction[];
}

/** Persisted delivery state (data/notifications-state.json), keyed by id. */
export interface NotificationStateEntry {
  readonly status: NotificationStatus;
  readonly createdAt: string;
  readonly deliveredAt?: string;
  readonly consumedAt?: string;
  readonly consumedBy?: NotificationAckAction;
}

export interface NotificationsResponse {
  readonly notifications: readonly NotificationItem[];
}

export interface NotificationAckResponse {
  readonly id: string;
  readonly status: NotificationStatus;
}

export interface NotificationTestResponse {
  readonly notification: NotificationItem;
}

// ─── Settings ───────────────────────────────────────────────────────────

/** Subset of AppConfig exposed via GET /api/settings (UI-editable surface). */
export interface SettingsConfigSubset {
  readonly repos: readonly string[];
  readonly boundaryHour: number;
  readonly timezone: string;
  readonly tracking: TrackingConfig;
  readonly sensitivity: {
    readonly default: SensitivityLevel;
  };
  readonly search: SearchConfig;
  readonly activities: ActivityScopeConfig;
  readonly calendar: CalendarConfig;
  readonly browser: string | null;
  readonly timer: TimerConfig;
  readonly report: { readonly roundingMinutes: number };
}

export interface SettingsResponse {
  readonly config: SettingsConfigSubset;
  readonly secretsMeta: {
    readonly jiraConfigured: boolean;
    readonly tempoConfigured: boolean;
    // Calendar_IcsUrl present — the feed URL is the secret here.
    readonly calendarConfigured: boolean;
  };
  readonly daemonVersion: string;
}

export interface AddRepoResponse {
  readonly repos: readonly string[];
}

// Picked folders expanded to addable repos: a repo stays itself, any other
// folder is scanned for repos inside.
export interface ResolveReposResponse {
  readonly repos: readonly string[];
  readonly alreadyAdded: number;
  // True when at least one picked folder was a root, not a repo.
  readonly scanned: boolean;
  readonly truncated: boolean;
}

// ─── Setup (first-run wizard) ───────────────────────────────────────────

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
  // projectKeys set to something other than the PROJ template placeholder.
  readonly tracking: boolean;
}

// GET /api/setup — wizard status + resolved token-page links.
export interface SetupResponse {
  readonly configured: SetupConfigured;
  // Stored non-secret identity fields for input prefill (never tokens).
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
  // Jira probe returns the account's display name — the wizard greets with it.
  readonly displayName?: string;
}

export interface SetupValidateResponse {
  readonly jira?: SetupProbeResult;
  readonly tempo?: SetupProbeResult;
}

// ─── Browsers (link opening) ────────────────────────────────────────────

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
  readonly browser: string | null;  // exe path used, null = system default
}

// ─── Report & Push ──────────────────────────────────────────────────────

export type ReportEntryKind = 'session' | 'manual';

export interface TaskDayReport {
  readonly date: string;        // YYYY-MM-DD
  readonly task: string;        // e.g. ATL-6173
  readonly totalSeconds: number;
  readonly sessionCount: number;
  readonly kind: ReportEntryKind;  // 'session' = aggregated git work, 'manual' = standalone entry
  readonly entryId?: string;       // ManualEntry.id — manual kind only
  readonly description?: string;   // manual kind only → worklog description
  readonly activity?: string;      // manual kind only → Tempo _Activity_ value
}

export interface TempoWorklog {
  readonly tempoWorklogId: number;
  readonly issueId: number;
  readonly startDate: string;
  readonly timeSpentSeconds: number;
  readonly description?: string;   // plain worklog text as Tempo has it now
  readonly activity?: string;      // _Activity_ attribute value
  readonly updatedAt?: string;     // Tempo-side last modification (ISO)
}

// POST /api/tempo-sync — refresh the month's Tempo snapshot on demand.
export interface TempoSyncResponse {
  readonly month: string;          // YYYY-MM
  readonly syncedAt: string;       // snapshot fetchedAt ('' when a closed month has none)
  readonly worklogCount: number;
  // Timesheets v2 — every read of Tempo is a sync: worklogs created there
  // without us are adopted (these, one per new entry), changes made only
  // there are taken (fast-forward), lost ownership is restored (linked).
  readonly adopted: readonly AdoptedEntry[];
  readonly fastForwarded: number;
  readonly linked: number;
  readonly conflicts: number;      // manual-entry conflicts left in the month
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
// with push-log ownership (mirror pull). One item per targeted worklog.
export interface TempoImportItem {
  readonly tempoWorklogId: number;
  readonly date: string;           // worklog startDate
  readonly task: string;           // resolved key, or 'issue #<id>' when unresolved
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

// One month of the user's Tempo worklogs as last fetched — the remote side
// of mirror-sync. Cached in data/tempo-cache/YYYY-MM.json.
export interface TempoMonthSnapshot {
  readonly month: string;          // YYYY-MM
  readonly accountId: string;
  readonly fetchedAt: string;
  readonly worklogs: readonly TempoWorklog[];
  // issueId → ticket key ('ATL-7446') — resolved at fetch time so foreign
  // rows render offline. Best-effort: an unresolved id is simply absent.
  readonly issueKeys?: Readonly<Record<string, string>>;
}

export interface JiraIssue {
  readonly issueId: number;
  readonly summary: string;
  // Summary freshness stamp for the TTL refresh; legacy entries without it
  // count as stale and pick one up on their first re-fetch.
  readonly fetchedAt?: string;
}

export type PushActionType = 'create' | 'update' | 'delete' | 'skip' | 'error';

export interface PushPlanEntry {
  readonly date: string;
  readonly task: string;
  readonly targetSeconds: number;
  readonly action: PushActionType;
  readonly detail: string;
  readonly issueId?: number;
  readonly existingWorklogId?: number;
  readonly extraWorklogIds?: readonly number[];
  readonly kind: ReportEntryKind;  // mirrors the source report entry
  readonly entryId?: string;       // manual kind: ManualEntry.id (pushLog key + snapshot)
  readonly description?: string;   // manual kind: text to send
  readonly activity?: string;      // manual kind: _Activity_ value to send
  readonly conflict?: boolean;     // the worklog was edited/removed on the Tempo side since our push
}

export interface PushResult {
  readonly posted: number;
  readonly updated: number;
  readonly deleted: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface ReportResponse {
  readonly from: string;
  readonly to: string;
  readonly entries: readonly TaskDayReport[];
  readonly taskTotals: Readonly<Record<string, number>>;
  readonly totalSeconds: number;
}

export interface PushLogEntry {
  readonly tempoWorklogId: number;
  readonly timeSpentSeconds: number;
  readonly pushedAt: string;
  readonly description?: string;   // snapshot of last pushed text — manual entries (drift detection)
  readonly activity?: string;      // snapshot of last pushed _Activity_ value
  // The base's day when it is not the key's day: a conflict resolved as
  // Mine on a worklog Tempo moved — the push moves it back.
  readonly startDate?: string;
}

// A pushed manual entry deleted locally: its Tempo worklog must eventually be
// deleted too. Recorded on local delete, consumed by the push delete pass.
export interface PushTombstone {
  readonly date: string;
  readonly task: string;
  readonly entryId: string;
  readonly tempoWorklogId: number;
  readonly deletedAt: string;
}

export interface PushResponse {
  readonly dryRun: boolean;
  readonly plan: readonly PushPlanEntry[];
  readonly result?: PushResult;
  // Commit push refused: the plan contains conflict entries (edited in Tempo
  // since our push) and force was not set. Nothing was executed.
  readonly blockedByConflicts?: boolean;
  // Timesheets v2 — a commit push reads Tempo first (a sync). When that
  // read adopted worklogs created there without us, nothing is sent: they
  // are shown before any push. Adopted by the read after a push = new rows
  // that appeared meanwhile, the push itself went out.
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

// ─── Activity Evaluator ─────────────────────────────────────────────────

export interface ActivitySignals {
  readonly hasDynamics: boolean;
  readonly hasCommit: boolean;
  readonly deltaMagnitude: number; // per-file churn line-equivalent (GitDelta.magnitude)
}

export interface TickInput {
  readonly sessionId: string;
  readonly signals: ActivitySignals;
  readonly maxTicks: number;
}

export interface EvaluatorOptions {
  // A manual timer is running: it sits in the leader's seat.
  readonly timerRunning?: boolean;
  // Sessions on other work than the running timer's — only they can take
  // the count from it. Absent: the timer gives it to nobody.
  readonly timerRivals?: ReadonlySet<string>;
}

export interface EvaluatorResult {
  readonly scores: Map<string, SessionScore>;
  readonly leaderId: string | null;
  // The running timer kept the lead (leaderId is then null).
  readonly timerLeads?: boolean;
  // Sessions that cleared the timer's bar on this tick without taking the
  // count: a candidate among them becomes a session of the day, waiting.
  readonly confirmedIds?: readonly string[];
}

export interface SessionScore {
  readonly score: number;
  readonly maxScore: number;
  readonly normalizedScore: number; // score / maxScore (0..1)
  readonly ema: number;
  readonly etaTicks: number; // ticks until auto-pause with no further activity
  readonly isIdleTimeout: boolean; // score == 0
}
