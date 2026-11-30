import { ChangeDetectorRef, Component, ElementRef, EventEmitter, HostBinding, Input, OnChanges, OnDestroy, Output, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { JiraLinkService, canBrowseTicket } from '../jira-link.util';
import {
  ActivityType, ConflictField, ConflictKind, DEVELOPMENT_ACTIVITY, EntryConflict, Favorite, FavoriteInput,
  ManualEntry, ManualEntryInput, ManualEntryPatch, MonthDayTask, PushFailure, ResolveSide,
  SensitivityLevel, SensitivityPill, SessionDetail, TimerBindInput, TimerState, TimerView, normalizeFavName,
} from '../../../models/workday.models';
import { TimerTimeComponent } from '../../../timer/timer-time.component';
import { formatMinutes, liveMinutes, liveShareMs } from '../../../timer/timer-clock.util';
import { activityLabel, activityOptions } from '../activity.util';
import { DurationInputDirective } from '../duration-field/duration-input.directive';
import { CtxMenuEntry, closeCtxMenuWithin, openAnchoredMenu, toggleAnchoredMenu } from '../ctx-menu.util';
import { CTX_ICON } from '../ctx-icons.util';
import { SessionRowComponent, SessionRowState, sessionRowState } from '../session-row/session-row.component';
import { staminaHeat } from '../session-row/stamina-heat.util';
import { FEED_SORT_DEFAULT, FeedSortMode } from '../feed-sort.util';

const FRESH_WINDOW_MS = 4000;
const STEP_MINUTES = 15;
const MIN_MINUTES = 15;
const MAX_MINUTES = 480;
const DRAFT_MINUTES = 30;
// Safety net: a pending patch the data never confirms (failed PATCH) reverts
// the optimistic row after this long.
const PENDING_TTL_MS = 10_000;
// Delete is instant with a client-side undo: the row stays struck-through
// with a burning ↩ for this long, then collapses and the DELETE goes out.
const UNDO_WINDOW_MS = 3000;
// Safety net, same idea as PENDING_TTL_MS: a committed delete the data never
// confirms (DELETE lost — e.g. daemon down mid-request) un-hides after this
// long. Longer than every refresh cadence in the system (tray poll 10s,
// daemon tick 30s), so a stale read can never outlive it and resurrect a
// successfully deleted row.
const HIDDEN_TTL_MS = 45_000;
const REMOVE_ANIM_MS = 240;
const FAV_FEEDBACK_MS = 1200;
// Batch / instant static rows fly in once with a staggered pop.
const POP_ANIM_MS = 500;
const POP_STAGGER_MS = 80;
// Re-sorts run as a FLIP flight, never a teleport. The flight starts a beat
// AFTER the row change that caused it (its collapse/pop reads first), the
// biggest rank jumper lifts off the glass for the trip.
const REORDER_DELAY_MS = 260;
const REORDER_FLIGHT_MS = 440;
// Sheet seek: the flash holds its hue a beat past the 1.6s fade.
const SEEK_FADE_MS = 1700;
const NO_REPORTED: ReadonlyMap<string, number> = new Map<string, number>();

// Live rows inside a block: the one accruing first, then the held one, then
// the frozen ones.
const LIVE_RANK: Readonly<Record<SessionRowState, number>> = { tracking: 0, paused: 1, waiting: 2, closed: 3 };

interface SpeedPillOption {
  readonly key: SensitivityLevel;
  readonly label: string;
  readonly hint: string;
}

// One ticket's day — the identity printed once over the rows it carries.
// Rows: live sessions, each closed session, the single folded "manual
// added" row, then each described entry. A block with a live session is HOT:
// it stands above the suggestions and wears the rim. All sums are DISPLAY
// sums: a row in its undo window has already left them.
interface TicketBlock {
  readonly task: string;                        // ticket key, or '—' for taskless
  readonly at: string;                          // newest fact — feed position
  readonly live: readonly SessionDetail[];      // open, the accruing one first
  readonly sessions: readonly SessionDetail[];  // closed, newest first
  readonly sessionRows: readonly SessionDetail[]; // live + closed — one list, one DOM node per session
  readonly hot: boolean;
  readonly quiet: boolean;                      // hot, but nothing accrues — the rim stands still
  readonly heat: string;                        // the accruing session's temperature (rim colour)
  readonly folded: readonly ManualEntry[];      // unnamed adds behind one row
  readonly named: readonly ManualEntry[];       // described entries, oldest first
  readonly foreign: readonly MonthDayTask[];    // sheet: Tempo worklogs we do not own
  readonly rowCount: number;
  readonly totalMs: number;                     // header Σ (sheet: what Tempo gets)
  readonly foldedMinutes: number;               // manual added row share
}

// One side of a conflict as the card prints it: the fields that differ lit,
// the equal ones muted.
export interface ConflictSideView {
  readonly gone: boolean;                       // Tempo deleted it — nothing to show
  readonly task: string | null;                 // only when the sides sit on different tickets
  readonly date: string | null;                 // only when the sides sit on different days
  readonly type: string;
  readonly description: string;
  readonly duration: string;
  readonly litType: boolean;
  readonly litDescription: boolean;
  readonly litDuration: boolean;
}

interface ConflictPick {
  readonly side: ResolveSide;
  readonly conflict: EntryConflict;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// '2026-09-17' → '17 Sep'.
function shortDate(iso: string): string {
  return `${Number(iso.slice(8, 10))} ${MONTH_ABBR[Number(iso.slice(5, 7)) - 1] ?? ''}`;
}

// The daemon pours an add without a description into the ticket's manual
// added record — Development only.
function isBareDevelopment(e: ManualEntryInput): boolean {
  return e.description.trim() === '' && e.activity === DEVELOPMENT_ACTIVITY;
}

// What the chosen side does, in words — the row says it while ↩ burns.
function resolvedNoteText(pick: ConflictPick): string {
  const c = pick.conflict;
  if (pick.side === ResolveSide.Mine) {
    if (c.kind === ConflictKind.Deleted) return '✓ mine — the push recreates it in Tempo';
    if (c.kind === ConflictKind.Moved || c.kind === ConflictKind.Ticket) return '✓ mine — the push moves it back';
    return '✓ mine — the push overwrites Tempo';
  }
  if (c.kind === ConflictKind.Deleted) return '✓ Tempo — deleted here too';
  if (c.kind === ConflictKind.Moved && c.tempo) return `✓ Tempo — moves to ${shortDate(c.tempo.date)}`;
  if (c.kind === ConflictKind.Ticket && c.tempo) return `✓ Tempo — moves to ${c.tempo.task}`;
  return '✓ Tempo — its version taken';
}

// A suggestion accept in flight: the entry it creates (matched by the
// meeting sourceRef) is not a NEW thing — the offer row became it. So on
// first sight it slides from the offer's old spot into its place in the
// feed instead of popping in; a same-spot landing (the bottom suggestion)
// plays nothing at all.
export interface ArriveFrom {
  readonly sourceRef: string;
  readonly top: number;
}

/**
 * The day feed — ticket blocks: one identity header (the lid) per ticket,
 * rows inside. Live sessions are rows of their ticket's block, which makes
 * it HOT — hot blocks stand on top, the projected content (suggestions)
 * under them, the cold history below. Closed sessions stand as rows of
 * their own; unnamed manual time folds into a single
 * "⊕ manual added" row; described entries keep their own rows with the
 * usual edit/delete/favorite mechanics. Every local change is reported to
 * the parent as a live diff so the Day total moves in the same instant;
 * committed patches stay as optimistic overrides until the daemon's data
 * confirms them — no flicker between PATCH and refresh.
 */
@Component({
  selector: 'app-logged-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, DurationInputDirective, SessionRowComponent, TimerTimeComponent],
  templateUrl: './logged-panel.component.html',
  styleUrl: './logged-panel.component.scss',
})
export class LoggedPanelComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) entries: readonly ManualEntry[] = [];
  // Live sessions — rows of their ticket's block; they make it hot.
  @Input() openSessions: readonly SessionDetail[] = [];
  // Closed tracked sessions — rendered as read-only rows in the feed.
  @Input() closedSessions: readonly SessionDetail[] = [];
  // Sensitivity levels for a live session's Mode menu.
  @Input() speedPills: readonly SpeedPillOption[] = [];
  // Task key → ticket summary, for the name column. Absent key → placeholder.
  @Input() issueSummaries: Readonly<Record<string, string>> = {};
  @Input() actionPending = false;
  @Input() activityTypes: readonly ActivityType[] = [];
  @Input() activityAllowed: readonly string[] = [];
  @Input() favorites: readonly Favorite[] = [];
  // Id of the entry created by the latest cloud pick — opens the draft window.
  @Input() freshEntryId: string | null = null;
  // Latest suggestion accept — its entry arrives with a slide, not a pop.
  @Input() arriveFrom: ArriveFrom | null = null;
  // Card order — a display preference owned by the day view (window menu).
  @Input() feedSort: FeedSortMode = FEED_SORT_DEFAULT;
  // Jira site root — null (older daemon / no secrets) hides Open in browser.
  @Input() jiraBaseUrl: string | null = null;
  // The day's manual timers (Day tab only): a record a timer feeds wears
  // ⏸ / ▶ next to its time, and a running one ticks. timersAsOf — the
  // daemon's moment the timers' numbers were taken at.
  @Input() timers: readonly TimerView[] = [];
  @Input() timersAsOf: string = '';

  // ▶ / ⏸ next to a record's time.
  @Output() timerToggled = new EventEmitter<TimerView>();
  // A record on its way out has a live timer (timer id) — it stops first.
  @Output() timerPauseRequested = new EventEmitter<string>();
  // Start timer / Remove timer in a record's menu (entry id).
  @Output() timerStartRequested = new EventEmitter<string>();
  @Output() timerRemoveRequested = new EventEmitter<string>();
  // New timer in a ticket's menu: a running timer on a new record of the ticket.
  @Output() timerNewRequested = new EventEmitter<TimerBindInput>();

  // ─── Sheet — the Timesheets card of one day ────────────────────────────
  // Tickets are lines of the day's glass: the lid opens the body, Σ is what
  // Tempo gets (tracked time rounded), no hot zone, no favorites, taskless
  // sessions stay out.
  @Input() sheet = false;
  // No edits: today's snapshot on the Timesheets tab, or a closed month.
  @Input() readOnly = false;
  // A month closed in Tempo: conflicts show both sides, neither is offered.
  @Input() locked = false;
  @Input() date = '';
  @Input() roundingMinutes = 0;
  // Sheet: entry id → the minutes Tempo gets for it (the daemon's number —
  // what a timer counted goes out in whole blocks).
  @Input() reported: ReadonlyMap<string, number> = NO_REPORTED;
  @Input() conflicts: readonly EntryConflict[] = [];
  // Worklogs Tempo refused on the last push — their ticket says why.
  @Input() refusals: readonly PushFailure[] = [];
  // Tempo worklogs we do not own (a closed month, a ticket without a key).
  @Input() foreign: readonly MonthDayTask[] = [];
  // Rows adopted from Tempo the user has not been shown yet.
  @Input() unseen: ReadonlySet<string> = new Set<string>();

  // Pause / resume / mode of a live session — the day view's pill channel:
  // 'pause' → pause API, a level → sensitivity API (which also resumes).
  @Output() pillSelected = new EventEmitter<{ session: SessionDetail; pill: SensitivityPill; keepPause?: boolean }>();
  // Stop of an open session (id) — live or frozen; the daemon closes it.
  @Output() sessionStopRequested = new EventEmitter<string>();
  @Output() patchCommitted = new EventEmitter<{ id: string; patch: ManualEntryPatch }>();
  // Fired when the undo window closes — the entry is gone for the user; the
  // parent sends the actual DELETE (undo never re-creates server-side).
  @Output() deleteCommitted = new EventEmitter<string>();
  // Same contract for a closed session (id) and a whole ticket block (task).
  @Output() sessionDeleteCommitted = new EventEmitter<string>();
  @Output() taskDeleteCommitted = new EventEmitter<string>();
  // Stop & Delete of a hot block (task): its open sessions are stopped and go too.
  @Output() taskStopDeleteCommitted = new EventEmitter<string>();
  @Output() favoriteAdded = new EventEmitter<FavoriteInput>();
  // Add time on a card: a new entry for that ticket (the ＋Log path).
  @Output() entryAdded = new EventEmitter<ManualEntryInput>();
  // Uncommitted + unconfirmed local minutes vs the server data — the parent
  // adds it to the Day total so it moves together with the feed.
  @Output() liveDiffChanged = new EventEmitter<number>();
  // Sheet: a conflict side taken — fired when its undo window closes.
  @Output() resolveCommitted = new EventEmitter<{ entryId: string; side: ResolveSide }>();
  // Sheet: the day's Σ as the card shows it (ms) — the lid prints it.
  @Output() dayTotalChanged = new EventEmitter<number>();
  // Sheet: entries with a side taken (↩ burning or the resolve on its way) —
  // their conflicts no longer wait for the user.
  @Output() sidesPendingChanged = new EventEmitter<readonly string[]>();

  public constructor(private host: ElementRef<HTMLElement>, private cdr: ChangeDetectorRef, private jiraLink: JiraLinkService) {}

  @HostBinding('class.sheet')
  get isSheet(): boolean { return this.sheet; }

  // Sheet: tickets whose body is open — the lid toggles it; what needs the
  // user (a new conflict, a refusal, an unseen adopted row) opens it once.
  readonly openTasks = new Set<string>();
  private readonly attended = new Set<string>();
  // Sheet: a side taken burns a ↩ for the undo window, then the resolve goes
  // out; the row keeps saying the choice until the data drops the conflict
  // (or HIDDEN_TTL_MS says the call was lost and the conflict honestly returns).
  private readonly pickTimers = new Map<string, ConflictPick & { readonly timer: ReturnType<typeof setTimeout> }>();
  private readonly resolving = new Map<string, ConflictPick & { readonly at: number }>();
  private lastEmittedTotal = -1;
  private lastSidesPending = '';

  // Draft window state — one fresh row at a time.
  freshId: string | null = null;
  freshMinutes: number | null = null;
  private freshBase: number | null = null;
  private freezeTimer: ReturnType<typeof setTimeout> | null = null;

  // The row form — one at a time: an entry's edit (editingId) or the Add
  // time draft on a card (draftTask); both share the edit* fields.
  editingId: string | null = null;
  draftTask: string | null = null;
  // The draft is New timer's: ▶ in the time slot instead of minutes.
  draftTimer = false;
  // A saved row between its POST and the entry's landing: the Add time draft
  // held as a plain row (the card never collapses and regrows), or a Log
  // cloud entry born in the feed at once. It counts in every total; the
  // refresh that carries the entry takes its place, the action's end without
  // it lets it go.
  draftPending: ManualEntryInput | null = null;
  // The pending row is a timer's record: it reads as one already running.
  pendingTimer = false;
  // Log cloud rows enter with the row-in a landed entry would play; an entry
  // landing mid-entrance finishes it instead of snapping in.
  pendingEnters = false;
  private pendingShownAt = 0;
  // Feed position of the card it stands in — a born card has nothing else.
  private pendingAt = '';
  // A bare Development draft landing on an existing manual added record has
  // no row to become: the pending row folds away while the record's time grows.
  draftMerging = false;
  private draftMerges = false;
  private mergeBase = 0;
  private mergeTimer: ReturnType<typeof setTimeout> | null = null;
  // The entry that replaced the pending row in place — no row-in on it.
  landedId: string | null = null;
  // A Log cloud bare Development add has no row of its own: the manual added
  // record it pours into shows the grown time until the data confirms it.
  private heldMergeId: string | null = null;
  // Ticket names the Log cloud knew — a card born from a pick wears its name
  // before the daemon's summaries carry it.
  private heldSummaries = new Map<string, string>();
  editMinutes = 30;
  // The time a timer-fed record showed when its form opened; null otherwise.
  private editBaseMinutes: number | null = null;
  editActivity = '';
  editDescription = '';
  // The entry's activity at morph-open — kept in the options even when the
  // allow-list has since scoped it out, so the select can show it.
  private editPinnedActivity = '';

  // Optimistic overrides: patch sent, refresh not yet confirming it.
  private pending = new Map<string, ManualEntryPatch>();
  private pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  // Delete pipeline: undo window (timer) → collapse animation → hidden until
  // the server data drops the row. The live diff excludes an entry from the
  // first stage. Hidden masks carry their commit timestamp: data still
  // holding the id past HIDDEN_TTL_MS means the DELETE was lost — unhide.
  private deleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  removingIds = new Set<string>();
  private hiddenIds = new Map<string, number>();
  private removeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  // Same three-stage pipeline for closed sessions (keyed by session id)...
  private sesDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  sesRemovingIds = new Set<string>();
  private sesHiddenIds = new Map<string, number>();
  private sesRemoveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // ...and for whole ticket blocks (keyed by task): one undo per block.
  private taskDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  removingTasks = new Set<string>();
  private hiddenTasks = new Map<string, number>();
  // Blocks whose pending delete takes the live sessions too (Stop & Delete),
  // and the live rows already committed that way — masked until the daemon
  // confirms (a session reborn by fresh activity has a new id and shows).
  private stopDeleteTasks = new Set<string>();
  private stoppedLiveIds = new Map<string, number>();
  private taskRemoveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Blocks mid whole-card fold: deleting the block's last content collapses
  // the card in ONE motion (the ctx-menu delete's collapse) — the row's own
  // collapse is suppressed and the commits ride the fold's timer.
  foldingTasks = new Set<string>();
  private foldPending = new Map<string, (() => void)[]>();

  // Pop pipeline: new static rows (batch / instant) fly in once, staggered.
  // The fresh draft has its own row-in and is skipped.
  private seenIds = new Set<string>();
  private firstEntriesChange = true;
  poppingIds = new Set<string>();
  popDelayMs = new Map<string, number>();
  private popTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Accepted-suggestion row mid-slide — suppresses the fresh/pop entry
  // animation (the class outlives the slide: re-enabling `animation` would
  // replay row-in from scratch).
  arrivingId: string | null = null;

  // "★ added to favorites" feedback riding the description for ~1.2s.
  favDoneId: string | null = null;
  private favDoneTimer: ReturnType<typeof setTimeout> | null = null;

  // The card order actually shown. When the target order drifts away from it
  // (a new fact bubbles a card, a delete drops one back, the sort mode
  // changes), the cards FLY to their new spots instead of teleporting.
  private displayOrder: string[] = [];
  // Which of the shown cards stand in the hot zone. Follows displayOrder, not
  // the data: a card that just went hot/cold crosses the suggestions with the
  // same FLIP flight instead of teleporting over them.
  private displayHot = new Set<string>();
  private reorderTimer: ReturnType<typeof setTimeout> | null = null;
  private flipCleanTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

  private lastEmittedDiff = 0;

  ngOnChanges(changes: SimpleChanges): void {
    // A real pick fires this while the feed is alive (firstChange false). On
    // re-creation — switching tabs back to Day — Angular replays the still-set
    // freshEntryId as a firstChange; ignore it, or the last row re-opens its
    // draft stepper every time the user returns to the Day view.
    if (changes['freshEntryId'] && !changes['freshEntryId'].firstChange
        && this.freshEntryId) {
      this.freeze(); // a new pick supersedes any still-open draft
      // The id comes back ahead of the refresh carrying the entry — the
      // pending row stays until that refresh, or the card would blink.
      if (this.draftPending) this.landedId = this.freshEntryId;
      this.freshId = this.freshEntryId;
      this.freshMinutes = null;
      this.armFreeze();
    }
    // The daemon answers in a second or two — the card menus stay shut
    // meanwhile, or the same action is easily fired twice.
    if (changes['actionPending'] && this.actionPending) closeCtxMenuWithin(this.host.nativeElement);
    if (changes['entries']) {
      // The fresh entry lands with the refresh that follows the POST — pick up
      // its minutes as the stepper base once it appears.
      if (this.freshId !== null && this.freshMinutes === null) {
        const e = this.entries.find(x => x.id === this.freshId);
        if (e) {
          this.freshMinutes = e.minutes;
          this.freshBase = e.minutes;
          if (this.sheet) this.openTasks.add(e.task); // the logged row lands in sight
        }
      }
      this.reconcilePending();
      this.landPending();
      this.reconcileDeletes();
      this.detectPops();
      if (this.editingId !== null && !this.entries.some(e => e.id === this.editingId)) {
        this.editingId = null; // the edited entry is gone (external change)
      }
    }
    if (changes['entries'] || changes['closedSessions']) {
      this.reconcileTrackedDeletes();
      this.recomputeLive();
    } else if (changes['timers'] || changes['reported']) {
      this.recomputeLive();
    }
    // The action is over and nothing landed — the add failed; let it go.
    if (changes['actionPending'] && !this.actionPending) this.dropUnlanded();
    // A sort-mode switch is a direct action — fly now, no row beat to wait
    // for. A tick later: the flight measures rendered cards.
    if (changes['feedSort'] && !changes['feedSort'].firstChange) {
      setTimeout(() => this.playReorder(false));
    }
    if (this.sheet) {
      if (changes['conflicts'] || changes['refusals'] || changes['unseen'] || changes['entries']) this.openAttention();
      if (changes['conflicts'] || changes['entries']) this.reconcileResolving();
      this.emitSheetTotal();
    }
  }

  ngOnDestroy(): void {
    this.freeze(); // don't lose a pending stepper diff on teardown
    // Deletes past their undo click are the user's intent — commit them now
    // instead of silently resurrecting the rows on the next visit. Committed
    // ids go hidden so the block commits below can't re-emit them.
    for (const [id, timer] of this.deleteTimers) {
      clearTimeout(timer);
      this.hiddenIds.set(id, Date.now());
      this.deleteCommitted.emit(id);
    }
    this.deleteTimers.clear();
    for (const [id, timer] of this.sesDeleteTimers) {
      clearTimeout(timer);
      this.sessionDeleteCommitted.emit(id);
    }
    this.sesDeleteTimers.clear();
    for (const [task, timer] of this.taskDeleteTimers) {
      clearTimeout(timer);
      this.commitTaskDelete(task);
    }
    this.taskDeleteTimers.clear();
    // A side taken is the user's choice too.
    for (const [id, pick] of [...this.pickTimers]) {
      clearTimeout(pick.timer);
      this.commitPick(id);
    }
    if (this.favDoneTimer) clearTimeout(this.favDoneTimer);
    if (this.mergeTimer !== null) clearTimeout(this.mergeTimer);
    if (this.reorderTimer !== null) clearTimeout(this.reorderTimer);
    this.pendingTimers.forEach(t => clearTimeout(t));
    this.removeTimers.forEach(t => clearTimeout(t));
    this.sesRemoveTimers.forEach(t => clearTimeout(t));
    this.taskRemoveTimers.forEach(t => clearTimeout(t));
    this.popTimers.forEach(t => clearTimeout(t));
    // Mid-fold commits must not be lost with their timer.
    for (const commits of this.foldPending.values()) {
      for (const c of commits) c();
    }
    this.foldPending.clear();
    this.foldingTasks.clear();
  }

  // ─── Pop-in for new static rows (batch / instant) ──────────────────────

  // Fly in genuinely-new rows once, staggered. Silently adopt on the first
  // sight and on a wholesale set swap — only incremental additions to
  // today's log pop.
  private detectPops(): void {
    const ids = this.entries.map(e => e.id);
    const curSet = new Set(ids);
    const prev = this.seenIds;
    const anyVanished = [...prev].some(id => !curSet.has(id));
    const anyNew = ids.some(id => !prev.has(id));
    const swap = this.firstEntriesChange
      || (anyVanished && anyNew && prev.size > 0);
    this.firstEntriesChange = false;
    this.seenIds = curSet;
    if (swap) { this.clearPops(); return; }

    let stagger = 0;
    for (const e of this.entries) {
      const id = e.id;
      // An accepted suggestion's entry slides from the offer's old spot —
      // checked before the fresh skip: accepts open the draft window too.
      if (!prev.has(id) && this.arriveFrom && e.sourceRef === this.arriveFrom.sourceRef) {
        this.playArrive(id, this.arriveFrom.top);
        continue;
      }
      // Existing, draft, or foldable (merges into the manual added row).
      if (prev.has(id) || id === this.freshId || this.isFoldable(e)) continue;
      this.poppingIds.add(id);
      this.popDelayMs.set(id, stagger);
      const total = stagger + POP_ANIM_MS;
      stagger += POP_STAGGER_MS;
      const t = setTimeout(() => {
        this.poppingIds.delete(id);
        this.popDelayMs.delete(id);
        this.popTimers.delete(id);
      }, total);
      this.popTimers.set(id, t);
    }
  }

  private clearPops(): void {
    this.popTimers.forEach(t => clearTimeout(t));
    this.popTimers.clear();
    this.poppingIds.clear();
    this.popDelayMs.clear();
    this.arrivingId = null;
  }

  // FLIP: start the row at the offer's old Y, settle into its natural spot.
  // Runs a tick later — the row isn't in the DOM until this change renders.
  private playArrive(id: string, fromTop: number): void {
    this.arrivingId = id;
    setTimeout(() => {
      const row = this.host.nativeElement.querySelector<HTMLElement>(
        `.wl[data-eid="${CSS.escape(id)}"]`);
      if (!row) return;
      const delta = fromTop - row.getBoundingClientRect().top;
      if (Math.abs(delta) < 8) return; // bottom suggestion: same spot, no motion
      row.style.transition = 'none';
      row.style.transform = `translateY(${delta}px)`;
      void row.offsetHeight;
      row.style.transition = 'transform 0.32s cubic-bezier(0.25, 0.9, 0.3, 1)';
      row.style.transform = '';
      setTimeout(() => { row.style.transition = ''; }, 360);
    });
  }

  // ─── Feed — ticket blocks, newest first ────────────────────────────────

  // Every fact of the day lives in its ticket's block. Cards render in
  // displayOrder, not the target order: born cards insert straight at their
  // spot, vanished cards drop out in place, but a SURVIVOR whose rank changed
  // keeps its old position here — the deferred FLIP flight moves it.
  get feedBlocks(): readonly TicketBlock[] {
    const blocks = this.buildBlocks();
    const target = this.sortTasks(blocks);
    const present = new Set(target);
    const rank = new Map(target.map((t, i) => [t, i]));
    const hotNow = new Set(blocks.filter(b => b.hot).map(b => b.task));
    const merged = this.displayOrder.filter(t => present.has(t));
    for (const t of [...this.displayHot]) {
      if (!present.has(t)) this.displayHot.delete(t);
    }
    for (const t of target) {
      if (merged.includes(t)) continue;
      const r = rank.get(t) ?? 0;
      let idx = merged.findIndex(k => (rank.get(k) ?? Infinity) > r);
      if (idx < 0) idx = merged.length;
      merged.splice(idx, 0, t);
      if (hotNow.has(t)) this.displayHot.add(t); // born cards take their zone at once
    }
    this.displayOrder = merged;
    if (merged.some((t, i) => t !== target[i]) || !this.sameHotZone(hotNow)) this.scheduleReorder();
    const index = new Map(merged.map((t, i) => [t, i]));
    return blocks.sort((a, b) => (index.get(a.task) ?? 0) - (index.get(b.task) ?? 0));
  }

  // The target order: hot blocks first (the accruing one on top, then by
  // freshness), the cold history by the active mode. Recency: the block
  // stands on its newest fact. Sum: biggest day total first, recency breaks
  // ties.
  private sortTasks(blocks: readonly TicketBlock[]): string[] {
    const zone = (b: TicketBlock): number => this.sheet || !b.hot ? 2 : b.quiet ? 1 : 0;
    return [...blocks]
      .sort((a, b) => zone(a) - zone(b)
        || (!a.hot && this.feedSort === 'sum'
          ? (b.totalMs - a.totalMs || b.at.localeCompare(a.at))
          : b.at.localeCompare(a.at)))
      .map(b => b.task);
  }

  private sameHotZone(hotNow: ReadonlySet<string>): boolean {
    return hotNow.size === this.displayHot.size && [...hotNow].every(t => this.displayHot.has(t));
  }

  // Flex order of a card: hot zone above the projected content, cold below.
  cardOrder(b: TicketBlock): number {
    return this.displayHot.has(b.task) ? 0 : 2;
  }

  // ─── FLIP re-sort — cards fly to their new spots, never teleport ───────

  private scheduleReorder(): void {
    if (this.reorderTimer !== null) return;
    this.reorderTimer = setTimeout(() => {
      this.reorderTimer = null;
      this.playReorder(true);
    }, REORDER_DELAY_MS);
  }

  // Measure standing cards → apply the target order → translate each
  // survivor from its old spot and release. The biggest rank jumper is the
  // traveler: it lifts off the glass for the flight (a mode switch moves
  // everyone — no single card to spotlight). Mid-fold cards are left alone;
  // their collapse owns the element's inline styles.
  private playReorder(withTraveler: boolean): void {
    const blocks = this.buildBlocks();
    const target = this.sortTasks(blocks);
    const hotNow = new Set(blocks.filter(b => b.hot).map(b => b.task));
    if (this.displayOrder.length === target.length
        && this.displayOrder.every((t, i) => t === target[i])
        && this.sameHotZone(hotNow)) return;
    const before = new Map<string, number>();
    for (const c of this.host.nativeElement.querySelectorAll<HTMLElement>('.blk')) {
      before.set(c.dataset['task'] ?? '', c.getBoundingClientRect().top);
    }
    const oldRank = new Map(this.displayOrder.map((t, i) => [t, i]));
    let traveler = '';
    let travelerJump = 0;
    if (withTraveler) {
      target.forEach((t, i) => {
        const jump = Math.abs((oldRank.get(t) ?? i) - i);
        if (jump > travelerJump) { travelerJump = jump; traveler = t; }
      });
    }
    this.displayOrder = [...target];
    this.displayHot = hotNow;
    this.cdr.detectChanges();
    const moved: HTMLElement[] = [];
    for (const c of this.host.nativeElement.querySelectorAll<HTMLElement>('.blk')) {
      const task = c.dataset['task'] ?? '';
      const was = before.get(task);
      if (was === undefined) continue;
      if (this.removingTasks.has(task) || this.foldingTasks.has(task)) continue;
      const delta = was - c.getBoundingClientRect().top;
      if (Math.abs(delta) < 1) continue;
      const stale = this.flipCleanTimers.get(c);
      if (stale !== undefined) clearTimeout(stale);
      c.style.transition = 'none';
      c.style.transform = `translateY(${delta}px)`;
      c.classList.toggle('traveler', task === traveler);
      moved.push(c);
    }
    if (moved.length === 0) return;
    void this.host.nativeElement.offsetHeight; // reflow pins the start positions
    for (const c of moved) {
      c.style.transition = `transform ${REORDER_FLIGHT_MS}ms cubic-bezier(0.4, 0, 0.2, 1)`;
      c.style.transform = '';
      this.flipCleanTimers.set(c, setTimeout(() => {
        c.style.transition = '';
        c.classList.remove('traveler');
      }, REORDER_FLIGHT_MS + 140));
    }
  }

  private buildBlocks(): TicketBlock[] {
    interface Bucket { live: SessionDetail[]; sessions: SessionDetail[]; folded: ManualEntry[]; named: ManualEntry[]; foreign: MonthDayTask[] }
    const byTask = new Map<string, Bucket>();
    const bucketOf = (task: string): Bucket => {
      let b = byTask.get(task);
      if (!b) { b = { live: [], sessions: [], folded: [], named: [], foreign: [] }; byTask.set(task, b); }
      return b;
    };
    // The Timesheets tab has no place for time without a ticket.
    const shown = (task: string | null): boolean => !this.sheet || task !== null;
    // A live session always shows — no delete mask can hide running time,
    // except the rows a Stop & Delete has just sent to the daemon.
    for (const s of this.openSessions) {
      if (!this.stoppedLiveIds.has(s.id) && shown(s.task)) bucketOf(s.task ?? '—').live.push(s);
    }
    for (const s of this.closedSessions) {
      const task = s.task ?? '—';
      if (this.hiddenTasks.has(task) || this.sesHiddenIds.has(s.id) || !shown(s.task)) continue;
      bucketOf(task).sessions.push(s);
    }
    for (const e of this.entries) {
      if (this.hiddenIds.has(e.id) || this.hiddenTasks.has(e.task)) continue;
      const b = bucketOf(e.task);
      if (this.isFoldable(e)) b.folded.push(e);
      else b.named.push(e);
    }
    if (this.sheet) {
      for (const f of this.foreign) bucketOf(f.task).foreign.push(f);
    }
    // The pending row's card — born when the ticket has nothing else today.
    const held = this.draftPending;
    if (held) bucketOf(held.task);
    const blocks: TicketBlock[] = [];
    for (const [task, b] of byTask) {
      const heldRow = held?.task === task ? held : null;
      const heldMinutes = heldRow ? this.heldMinutes : 0;
      const heldBare = heldRow !== null && isBareDevelopment(heldRow);
      b.live.sort((x, y) => LIVE_RANK[sessionRowState(x)] - LIVE_RANK[sessionRowState(y)]
        || y.lastSeenAt.localeCompare(x.lastSeenAt));
      b.sessions.sort((x, y) => y.startedAt.localeCompare(x.startedAt));
      const liveMs = b.live.reduce((sum, s) => sum + s.effectiveDurationMs, 0);
      const leader = b.live.find(s => sessionRowState(s) === 'tracking' && s.normalizedScore > 0);
      b.named.sort((x, y) => x.createdAt.localeCompare(y.createdAt));
      const trkMs = b.sessions.reduce(
        (sum, s) => sum + (this.sesGone(s.id) ? 0 : s.effectiveDurationMs), 0);
      // A pending bare Development row is manual added time, any other an entry.
      const foldedMinutes = b.folded.reduce(
        (sum, e) => sum + (this.isGoneLocally(e.id) ? 0 : this.displayMinutes(e)), 0)
        + (heldBare ? heldMinutes : 0);
      const namedMinutes = b.named.reduce(
        (sum, e) => sum + (this.isGoneLocally(e.id) ? 0 : this.rowMinutes(e)), 0)
        + (heldBare ? 0 : heldMinutes);
      const foreignMs = b.foreign.reduce((sum, f) => sum + f.seconds * 1000, 0);
      const at = [
        ...b.live.map(s => s.lastSeenAt),
        ...b.sessions.map(s => s.lastSeenAt),
        ...b.folded.map(e => e.createdAt),
        ...b.named.map(e => e.createdAt),
        ...(heldRow ? [this.pendingAt] : []),
      ].sort().pop() ?? '';
      // Sheet Σ = what Tempo gets: the tracked aggregate rounded, entries as
      // the daemon reports them, foreign worklogs exact.
      const trackedAlive = b.live.length > 0
        || b.sessions.some(s => !this.sesGone(s.id))
        || b.folded.some(e => !this.isGoneLocally(e.id))
        || (heldBare && heldMinutes > 0);
      const totalMs = this.sheet
        ? this.roundTracked(liveMs + trkMs + foldedMinutes * 60_000, trackedAlive) + namedMinutes * 60_000 + foreignMs
        : liveMs + trkMs + (foldedMinutes + namedMinutes) * 60_000;
      blocks.push({
        task,
        at,
        live: b.live,
        sessions: b.sessions,
        sessionRows: [...b.live, ...b.sessions],
        hot: !this.sheet && b.live.length > 0,
        quiet: b.live.length > 0 && !leader,
        heat: leader ? staminaHeat(leader.normalizedScore) : '',
        folded: b.folded,
        named: b.named,
        foreign: b.foreign,
        rowCount: b.live.length + b.sessions.length + (b.folded.length > 0 ? 1 : 0) + b.named.length + b.foreign.length
          + (heldRow ? 1 : 0),
        totalMs,
        foldedMinutes,
      });
    }
    return blocks;
  }

  // The fold: unnamed manual time is one fact per ticket — the daemon keeps
  // it as a single manual added record, however many times it was poured in.
  private isFoldable(e: ManualEntry): boolean {
    return !!e.added;
  }

  trackByBlock(_i: number, b: TicketBlock): string {
    return `t:${b.task}`;
  }

  trackByEntry(_i: number, e: ManualEntry): string {
    return e.id;
  }

  trackBySession(_i: number, s: SessionDetail): string {
    return s.id;
  }

  // Σ is a sum only when there are parts: a one-row block keeps its number
  // in the header alone, the row's time slot stays empty.
  blockSum(b: TicketBlock): string {
    return b.totalMs > 0 ? this.formatDurationHm(b.totalMs) : '';
  }

  showSessionDur(b: TicketBlock): boolean {
    return b.rowCount >= 2;
  }

  // Transient states (draft wheel, edit input, undo) always own the slot —
  // the ≥2-rows rule only mutes the static print.
  showEntryDur(b: TicketBlock, e: ManualEntry): boolean {
    return b.rowCount >= 2 || this.isFresh(e) || this.editingId === e.id || this.timerOf(e) !== null;
  }

  showFoldedDur(b: TicketBlock): boolean {
    return b.rowCount >= 2 || this.foldedHasFresh(b) || b.folded.some(e => this.timerOf(e) !== null);
  }

  // ─── Manual timers on records ────────────────────────────────────────────

  timerOf(e: ManualEntry): TimerView | null {
    return this.timers.find(t => t.entryId === e.id) ?? null;
  }

  // A row with a timer keeps its own time slot — the ▶ / ⏸ lives there — so
  // its card never folds the time into the lid.
  blockHasTimer(b: TicketBlock): boolean {
    return b.folded.some(e => this.timerOf(e) !== null) || b.named.some(e => this.timerOf(e) !== null);
  }

  timerRunning(e: ManualEntry): boolean { return this.timerOf(e)?.state === TimerState.Running; }
  timerLive(t: TimerView): boolean { return t.state !== TimerState.Paused; }

  onTimerToggle(t: TimerView, ev: MouseEvent): void {
    ev.stopPropagation();
    if (this.actionPending || this.readOnly) return;
    this.timerToggled.emit(t);
  }

  // A running timer crossed a whole minute: the row's sum and the Day total
  // move in the same instant.
  onTimerMinute(): void {
    this.recomputeLive();
  }

  // A record on its way out takes its timer along — a live one stops first,
  // so nothing ticks under the undo window.
  private pauseTimerOf(e: ManualEntry): void {
    const timer = this.timerOf(e);
    if (timer && this.timerLive(timer)) this.timerPauseRequested.emit(timer.id);
  }

  // Start timer — only where the row has no ▶ / ⏸ of its own.
  private startTimerItems(e: ManualEntry): readonly CtxMenuEntry[] {
    if (this.sheet || this.timerOf(e) !== null) return [];
    return [{ icon: CTX_ICON.play, label: 'Start timer', action: (): void => this.timerStartRequested.emit(e.id) }];
  }

  // Remove timer — the whole timer leaves the row: its time, the ▶ at the
  // time, the row in the island; the hint says how much goes (no undo). A
  // record with nothing typed by hand has no such item: there it is Delete.
  private removeTimerItems(e: ManualEntry): readonly CtxMenuEntry[] {
    const timer = this.timerOf(e);
    if (!timer || timer.handMinutes < 1) return [];
    const share = liveShareMs(timer, Date.parse(this.timersAsOf), Date.now());
    return [{
      icon: CTX_ICON.timerOff,
      label: 'Remove timer',
      ...(share >= 60_000 ? { hint: `−${formatMinutes(share)}` } : {}),
      action: (): void => this.timerRemoveRequested.emit(e.id),
    }];
  }

  private get rawSumMinutes(): number {
    return this.entries.reduce((sum, e) => sum + e.minutes, 0);
  }

  // A deleted row leaves the totals the moment the undo window opens; a
  // pending one is in them from the moment it shows.
  private get displayedSumMinutes(): number {
    return this.entries.reduce(
      (sum, e) => sum + (this.isGoneLocally(e.id) ? 0 : this.displayMinutes(e)), 0)
      + this.heldMinutes;
  }

  // Folding into manual added, its time is already the record's.
  private get heldMinutes(): number {
    return this.draftPending !== null && !this.draftMerging ? this.draftPending.minutes : 0;
  }

  private isGoneLocally(id: string): boolean {
    return this.deleteTimers.has(id) || this.removingIds.has(id) || this.hiddenIds.has(id);
  }

  private sesGone(id: string): boolean {
    return this.sesDeleteTimers.has(id) || this.sesRemovingIds.has(id) || this.sesHiddenIds.has(id);
  }

  private taskGone(task: string): boolean {
    return this.taskDeleteTimers.has(task) || this.removingTasks.has(task) || this.hiddenTasks.has(task);
  }

  // Pending tracked deletes leave the Day total the moment their undo window
  // opens: gone sessions' observed time, plus — for a whole-block delete —
  // every entry of the block the entry pipeline isn't already counting.
  private get goneTrackedMinutes(): number {
    let ms = 0;
    for (const s of this.closedSessions) {
      if (this.sesGone(s.id) || this.taskGone(s.task ?? '—')) ms += s.effectiveDurationMs;
    }
    for (const s of this.openSessions) {
      const task = s.task ?? '—';
      if (this.stoppedLiveIds.has(s.id) || (this.stopDeleteTasks.has(task) && this.taskGone(task))) {
        ms += s.effectiveDurationMs;
      }
    }
    let minutes = ms / 60_000;
    for (const e of this.entries) {
      if (this.taskGone(e.task) && !this.isGoneLocally(e.id)) minutes += e.minutes;
    }
    return minutes;
  }

  // Keep the parent's live diff current: local overrides move the Day total
  // in the same instant; confirming refreshes settle the diff back to 0.
  private recomputeLive(): void {
    const diff = this.displayedSumMinutes - this.rawSumMinutes - this.goneTrackedMinutes;
    if (diff !== this.lastEmittedDiff) {
      this.lastEmittedDiff = diff;
      this.liveDiffChanged.emit(diff);
    }
    this.emitSheetTotal();
  }

  // ─── Sheet ───────────────────────────────────────────────────────────────

  // Tracked time lands in Tempo rounded to the block — the nearest one, never
  // under one while there is tracked time at all (the daemon's rule). With
  // rounding off the block is a minute.
  private roundTracked(ms: number, hasTracked: boolean): number {
    if (!hasTracked) return 0;
    const blockSeconds = (this.roundingMinutes > 0 ? this.roundingMinutes : 1) * 60;
    return Math.max(Math.round(Math.round(ms / 1000) / blockSeconds), 1) * blockSeconds * 1000;
  }

  // A record's time as its row prints it. On the sheet that is what Tempo
  // gets; a number typed here is exact and shows as typed at once.
  rowMinutes(e: ManualEntry): number {
    const shown = this.displayMinutes(e);
    if (!this.sheet || this.isFresh(e) || this.pending.get(e.id)?.minutes !== undefined) return shown;
    return this.reported.get(e.id) ?? shown;
  }

  // The day's Σ as the card shows it: a ticket in its undo window is gone.
  private emitSheetTotal(): void {
    if (!this.sheet) return;
    const total = this.buildBlocks().reduce((sum, b) => sum + (this.taskGone(b.task) ? 0 : b.totalMs), 0);
    if (total === this.lastEmittedTotal) return;
    this.lastEmittedTotal = total;
    this.dayTotalChanged.emit(total);
  }

  isOpen(b: TicketBlock): boolean {
    return !this.sheet || this.openTasks.has(b.task) || this.draftTask === b.task
      || (this.editingId !== null && [...b.folded, ...b.named].some(e => e.id === this.editingId));
  }

  // The lid opens and closes the body; its own handles (the key, ↩) act first.
  onLidClick(b: TicketBlock, ev: MouseEvent): void {
    if (!this.sheet) return;
    if ((ev.target as HTMLElement | null)?.closest('.tkt, .l-undo')) return;
    if (this.openTasks.has(b.task)) {
      if (this.draftTask === b.task) this.draftTask = null;
      this.openTasks.delete(b.task);
    } else {
      this.openTasks.add(b.task);
    }
  }

  private openAttention(): void {
    const reasons: [string, string][] = [
      ...this.conflicts.map((c): [string, string] => [`cf|${c.entryId}`, c.task]),
      ...this.refusals.map((r): [string, string] => [`rf|${r.task}|${r.entryId ?? ''}|${r.reason}`, r.task]),
      ...this.entries.filter(e => this.unseen.has(e.id)).map((e): [string, string] => [`in|${e.id}`, e.task]),
    ];
    for (const [key, task] of reasons) {
      if (this.attended.has(key)) continue;
      this.attended.add(key);
      this.openTasks.add(task);
    }
  }

  /** Bring a ticket forward: open it and flash it — red for a conflict, blue
   *  for a row new from Tempo. The host scrolls to the node. */
  seek(task: string, kind: 'cf' | 'in'): HTMLElement | null {
    if (!this.sheet) return null;
    this.openTasks.add(task);
    this.cdr.detectChanges();
    const el = this.cardEl(task);
    if (!el) return null;
    const hue = kind === 'cf' ? 'flash-cf' : 'flash-in';
    el.classList.remove('flash-cf', 'flash-in');
    el.classList.add(hue, 'seek');
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('seek')));
    setTimeout(() => el.classList.remove(hue), SEEK_FADE_MS);
    return el;
  }

  /** Is the ticket's body open — a row landing there is in the user's sight. */
  isTaskOpen(task: string): boolean {
    return this.openTasks.has(task);
  }

  /** Open a ticket's body — also one the data has not brought yet. */
  openTask(task: string): void {
    if (this.sheet) this.openTasks.add(task);
  }

  // Red glass: an open conflict or a refused worklog inside.
  isRedGlass(b: TicketBlock): boolean {
    return this.sheet && (b.named.some(e => this.openConflict(e) !== null) || this.refusalsOf(b.task).length > 0);
  }

  refusalsOf(task: string): readonly PushFailure[] {
    return this.sheet ? this.refusals.filter(r => r.task === task) : [];
  }

  // The entry's conflict, while no side is taken.
  openConflict(e: ManualEntry): EntryConflict | null {
    if (!this.sheet || this.pickTimers.has(e.id) || this.resolving.has(e.id)) return null;
    return this.conflicts.find(c => c.entryId === e.id) ?? null;
  }

  // What drifted, in words: the worklog fields the two sides disagree on.
  conflictSay(c: EntryConflict): string {
    if (c.kind === ConflictKind.Deleted) return 'Deleted in Tempo';
    const names: readonly string[] = c.fields;
    if (names.length === 0) return '';
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${names.length === 1 ? 'differs' : 'differ'}`;
  }

  // Tempo's side is its current version: the last sync plus its own edits.
  conflictSide(e: ManualEntry, c: EntryConflict, side: 'mine' | 'tempo'): ConflictSideView {
    const tempo = c.tempo;
    if (side === 'tempo' && !tempo) {
      return { gone: true, task: null, date: null, type: '', description: '', duration: '—', litType: false, litDescription: false, litDuration: false };
    }
    const onlyHere = c.kind === ConflictKind.Deleted;
    const lit = (field: ConflictField): boolean => onlyHere || c.fields.includes(field);
    const mine = { task: e.task, date: this.date, seconds: this.rowMinutes(e) * 60, description: this.displayDescription(e), activity: this.displayActivity(e) };
    const x = side === 'tempo' && tempo ? tempo : mine;
    return {
      gone: false,
      task: tempo && tempo.task !== e.task ? x.task : null,
      date: tempo && tempo.date !== this.date ? shortDate(x.date) : null,
      type: this.activityLabel(x.activity),
      description: x.description,
      duration: this.formatDurationHm(x.seconds * 1000),
      litType: lit(ConflictField.Activity),
      litDescription: lit(ConflictField.Description),
      litDuration: lit(ConflictField.Time),
    };
  }

  readonly sideMine = ResolveSide.Mine;
  readonly sideTempo = ResolveSide.Tempo;

  pickSide(e: ManualEntry, c: EntryConflict, side: ResolveSide, ev: MouseEvent): void {
    ev.stopPropagation();
    if (!this.sheet || this.locked || this.pickTimers.has(e.id)) return;
    this.pickTimers.set(e.id, { side, conflict: c, timer: setTimeout(() => this.commitPick(e.id), UNDO_WINDOW_MS) });
    this.emitSidesPending();
  }

  unpick(e: ManualEntry, ev: MouseEvent): void {
    ev.stopPropagation();
    const pick = this.pickTimers.get(e.id);
    if (!pick) return;
    clearTimeout(pick.timer);
    this.pickTimers.delete(e.id);
    this.emitSidesPending();
  }

  private emitSidesPending(): void {
    if (!this.sheet) return;
    const ids = [...new Set([...this.pickTimers.keys(), ...this.resolving.keys()])].sort();
    const key = ids.join('|');
    if (key === this.lastSidesPending) return;
    this.lastSidesPending = key;
    this.sidesPendingChanged.emit(ids);
  }

  isPicked(e: ManualEntry): boolean {
    return this.pickTimers.has(e.id);
  }

  // The chosen side in words — while ↩ burns and until the data catches up.
  resolvedNote(e: ManualEntry): string | null {
    const pick = this.pickTimers.get(e.id) ?? this.resolving.get(e.id);
    return pick ? resolvedNoteText(pick) : null;
  }

  private commitPick(id: string): void {
    const pick = this.pickTimers.get(id);
    if (!pick) return;
    this.pickTimers.delete(id);
    this.resolving.set(id, { side: pick.side, conflict: pick.conflict, at: Date.now() });
    this.resolveCommitted.emit({ entryId: id, side: pick.side });
  }

  private reconcileResolving(): void {
    const now = Date.now();
    for (const [id, r] of [...this.resolving]) {
      const pending = this.conflicts.some(c => c.entryId === id) && this.entries.some(e => e.id === id);
      if (!pending || now - r.at > HIDDEN_TTL_MS) this.resolving.delete(id);
    }
    this.emitSidesPending();
  }

  // ─── Row display (with optimistic overrides) ───────────────────────────

  displayMinutes(e: ManualEntry): number {
    if (this.isFresh(e)) return this.freshMinutes ?? e.minutes;
    const pendingMinutes = this.pending.get(e.id)?.minutes;
    if (pendingMinutes !== undefined) return pendingMinutes;
    // The timer's number is the fresher one: its answer lands ahead of the
    // day's refresh, and a running timer has counted on since.
    const timer = this.timerOf(e);
    if (!timer) return e.minutes;
    return Math.max(e.minutes, liveMinutes(timer, Date.parse(this.timersAsOf), Date.now()));
  }

  displayActivity(e: ManualEntry): string {
    return this.pending.get(e.id)?.activity ?? e.activity;
  }

  displayDescription(e: ManualEntry): string {
    return this.pending.get(e.id)?.description ?? e.description;
  }

  isFresh(e: ManualEntry): boolean {
    return e.id === this.freshId && this.freshMinutes !== null;
  }

  // The record without a description edits like any other.
  canEdit(e: ManualEntry): boolean {
    return !this.isFresh(e);
  }

  canDelete(e: ManualEntry): boolean {
    return !this.isFresh(e);
  }

  // ─── Row menus — grown from the row's handle by a left click ────────────

  // No right-click inside a card: the feed's own menu must not leak through
  // its surface. Text inputs keep the native one.
  onCardContextMenu(ev: MouseEvent): void {
    const target = ev.target as HTMLElement | null;
    if (target?.closest('input, textarea')) return;
    ev.preventDefault();
    ev.stopPropagation();
  }

  // The ticket key — the card's handle. Delete takes the whole card.
  onTicketMenu(b: TicketBlock, ev: MouseEvent): void {
    if (this.actionPending || this.readOnly || this.taskDeleted(b.task) || this.foldingTasks.has(b.task)) return;
    toggleAnchoredMenu(ev.currentTarget as HTMLElement, () => this.ticketMenuItems(b));
  }

  private ticketMenuItems(b: TicketBlock): readonly CtxMenuEntry[] {
    return [
      ...(b.task !== '—'
        ? [{ icon: CTX_ICON.add, label: 'Add time', action: (): void => this.openDraft(b.task) }] : []),
      ...(b.task !== '—' && !this.sheet
        ? [{ icon: CTX_ICON.play, label: 'New timer', action: (): void => this.openDraft(b.task, true) }] : []),
      ...(canBrowseTicket(this.jiraBaseUrl, b.task)
        ? [{ icon: CTX_ICON.globe, label: 'Open in browser', action: (): void => this.jiraLink.openTicket(this.jiraBaseUrl, b.task) },
           { separator: true as const }]
        : []),
      // A hot card's delete stops its live sessions first — they go with it.
      b.hot
        ? { icon: CTX_ICON.x, label: 'Stop and Delete', danger: true, action: () => this.deleteTaskCard(b.task, true) }
        : { icon: CTX_ICON.x, label: 'Delete', danger: true, action: () => this.deleteTaskCard(b.task) },
    ];
  }

  // A handle lights up only while its menu can open: not during the fresh
  // draft window, not on a struck row, not while the daemon is answering.
  entryMenuReady(e: ManualEntry): boolean {
    return !this.actionPending && !this.readOnly && !this.isFresh(e) && !this.isDeleted(e) && !this.taskDeleted(e.task);
  }

  addedMenuReady(b: TicketBlock): boolean {
    return !this.actionPending && !this.readOnly && !this.foldedHasFresh(b) && !this.foldedDeleted(b) && !this.taskDeleted(b.task);
  }

  // The type word — an entry's handle.
  onEntryMenu(e: ManualEntry, ev: MouseEvent): void {
    if (!this.entryMenuReady(e)) return;
    toggleAnchoredMenu(ev.currentTarget as HTMLElement, () => [
      ...this.startTimerItems(e),
      { icon: CTX_ICON.edit, label: 'Edit', action: () => this.onRowDblClick(e) },
      ...this.removeTimerItems(e),
      // Hidden only when structurally impossible (no description to name the
      // template); an exact duplicate shows as a disabled fact instead. The
      // Timesheets card has no favorites.
      ...(this.canFavorite(e) && !this.sheet
        ? [this.isInFavorites(e)
          ? { icon: CTX_ICON.star, label: 'In favorites', disabled: true,
              title: 'This exact task + description + duration is already saved', action: (): void => {} }
          : { icon: CTX_ICON.star, label: 'Add to favorites', action: () => this.addToFavorites(e) }]
        : []),
      { icon: CTX_ICON.x, label: 'Delete', danger: true, action: () => this.deleteEntry(e) },
    ]);
  }

  // The row of the record without a description: the same menu, less the
  // favorite — there is no text to name a template by.
  onAddedMenu(b: TicketBlock, m: ManualEntry, ev: MouseEvent): void {
    if (!this.addedMenuReady(b)) return;
    toggleAnchoredMenu(ev.currentTarget as HTMLElement, () => [
      ...this.startTimerItems(m),
      { icon: CTX_ICON.edit, label: 'Edit', action: () => this.onRowDblClick(m) },
      ...this.removeTimerItems(m),
      { icon: CTX_ICON.x, label: 'Delete', danger: true, action: () => this.deleteFolded(b) },
    ]);
  }

  // A favorite is task + name (description) — no description, nothing to save.
  private canFavorite(e: ManualEntry): boolean {
    return this.canEdit(e) && this.displayDescription(e).trim() !== '';
  }

  // Template identity mirrors the daemon: task + name (case/whitespace-
  // insensitive) + minutes. A changed duration is a new template again.
  private isInFavorites(e: ManualEntry): boolean {
    const name = normalizeFavName(this.displayDescription(e));
    const minutes = this.displayMinutes(e);
    return this.favorites.some(f =>
      f.task.toLowerCase() === e.task.toLowerCase()
      && normalizeFavName(f.name) === name
      && f.minutes === minutes);
  }

  private addToFavorites(e: ManualEntry): void {
    this.favoriteAdded.emit({
      name: this.displayDescription(e).trim(),
      task: e.task,
      minutes: this.displayMinutes(e),
      activity: this.displayActivity(e),
    });
    this.favDoneId = e.id;
    if (this.favDoneTimer) clearTimeout(this.favDoneTimer);
    this.favDoneTimer = setTimeout(() => this.favDoneId = null, FAV_FEEDBACK_MS);
  }

  // ─── Delete with undo ────────────────────────────────────────────────────

  isDeleted(e: ManualEntry): boolean {
    return this.deleteTimers.has(e.id) || this.removingIds.has(e.id);
  }

  private deleteEntry(e: ManualEntry): void {
    if (this.editingId === e.id) this.editingId = null;
    // The block's last row: this IS the card's delete — same struck state,
    // same header undo, same whole-card collapse.
    if (!this.blockHasOtherContent(e)) {
      this.deleteTaskCard(e.task);
      return;
    }
    this.pauseTimerOf(e);
    this.deleteTimers.set(e.id, setTimeout(() => this.startRemove(e.id), UNDO_WINDOW_MS));
    this.recomputeLive();
  }

  undoDelete(e: ManualEntry, ev: MouseEvent): void {
    ev.stopPropagation();
    const timer = this.deleteTimers.get(e.id);
    if (!timer) return;
    clearTimeout(timer);
    this.deleteTimers.delete(e.id);
    this.recomputeLive();
  }

  // The manual added row — deleted from its menu, one undo window.
  foldedDeleted(b: TicketBlock): boolean {
    return b.folded.length > 0 && b.folded.every(e => this.isDeleted(e));
  }

  foldedRemoving(b: TicketBlock): boolean {
    return b.folded.length > 0 && b.folded.every(e => this.removingIds.has(e.id));
  }

  deleteFolded(b: TicketBlock): void {
    const alive = b.folded.filter(e => !this.isDeleted(e));
    if (alive.length === 0) return;
    // The folded row as the block's last content — the card's delete.
    if (!this.blockHasOtherContent(alive[0])) {
      this.deleteTaskCard(b.task);
      return;
    }
    for (const e of alive) this.deleteEntry(e);
  }

  undoFolded(b: TicketBlock, ev: MouseEvent): void {
    ev.stopPropagation();
    for (const e of b.folded) this.undoDelete(e, ev);
  }

  // Undo window over: collapse the row, then send the DELETE. Undo past this
  // point doesn't exist — the design keeps it purely client-side. The block's
  // LAST content doesn't collapse as a row — the whole card folds with it.
  private startRemove(id: string): void {
    this.deleteTimers.delete(id);
    this.removingIds.add(id);
    const commit = (): void => {
      this.removingIds.delete(id);
      this.removeTimers.delete(id);
      this.hiddenIds.set(id, Date.now());
      this.deleteCommitted.emit(id);
    };
    const e = this.entries.find(x => x.id === id);
    if (e && !this.blockHasOtherContent(e)) {
      this.foldCardThen(e.task, commit);
      return;
    }
    this.removeTimers.set(id, setTimeout(commit, REMOVE_ANIM_MS));
  }

  // Anything else still occupying a row of the entry's block? Burning rows
  // (undo still offered) count — the card must not fold under an undo.
  // Another foldable entry shares THIS entry's row, so it doesn't hold the
  // card open on its own.
  private blockHasOtherContent(entry: ManualEntry): boolean {
    const hasOtherEntry = this.entries.some(e =>
      e.task === entry.task && e.id !== entry.id
      && !this.hiddenIds.has(e.id) && !this.removingIds.has(e.id)
      && !(this.isFoldable(e) && this.isFoldable(entry)));
    const hasSession = this.closedSessions.some(s =>
      (s.task ?? '—') === entry.task
      && !this.sesHiddenIds.has(s.id) && !this.sesRemovingIds.has(s.id));
    return hasOtherEntry || hasSession || this.hasLiveSession(entry.task);
  }

  // One motion for the block's last content: the exact ctx-menu delete
  // collapse; every commit that emptied the block rides the same timer.
  private foldCardThen(task: string, commit: () => void): void {
    const pending = this.foldPending.get(task);
    if (pending) { pending.push(commit); return; }
    this.foldPending.set(task, [commit]);
    this.foldingTasks.add(task);
    this.collapseCardEl(task);
    this.taskRemoveTimers.set(task, setTimeout(() => {
      this.taskRemoveTimers.delete(task);
      for (const c of this.foldPending.get(task) ?? []) c();
      this.foldPending.delete(task);
      this.foldingTasks.delete(task);
      this.cardEl(task)?.removeAttribute('style'); // insurance for a reused element
    }, REMOVE_ANIM_MS));
  }

  // Server data caught up (or the entry vanished externally) — drop the
  // local delete state for ids the data no longer carries. An id the data
  // STILL carries past HIDDEN_TTL_MS is a lost DELETE — unhide it, the row
  // honestly returns.
  private reconcileDeletes(): void {
    const alive = new Set(this.entries.map(e => e.id));
    const now = Date.now();
    for (const [id, hiddenAt] of [...this.hiddenIds]) {
      if (!alive.has(id) || now - hiddenAt > HIDDEN_TTL_MS) this.hiddenIds.delete(id);
    }
    for (const [id, timer] of [...this.deleteTimers]) {
      if (!alive.has(id)) {
        clearTimeout(timer);
        this.deleteTimers.delete(id);
      }
    }
  }

  // Same catch-up for the session and block pipelines: a session id gone from
  // the data (our DELETE landed, or an external change) drops its local
  // state; a task with no session and no entry left is a finished block
  // delete.
  private reconcileTrackedDeletes(): void {
    const now = Date.now();
    const aliveSes = new Set(this.closedSessions.map(s => s.id));
    for (const [id, hiddenAt] of [...this.sesHiddenIds]) {
      if (!aliveSes.has(id) || now - hiddenAt > HIDDEN_TTL_MS) this.sesHiddenIds.delete(id);
    }
    for (const [id, timer] of [...this.sesDeleteTimers]) {
      if (!aliveSes.has(id)) {
        clearTimeout(timer);
        this.sesDeleteTimers.delete(id);
      }
    }

    const aliveTasks = new Set<string>();
    for (const s of this.closedSessions) aliveTasks.add(s.task ?? '—');
    for (const e of this.entries) aliveTasks.add(e.task);
    for (const [task, hiddenAt] of [...this.hiddenTasks]) {
      if (!aliveTasks.has(task) || now - hiddenAt > HIDDEN_TTL_MS) this.hiddenTasks.delete(task);
    }
    const liveIds = new Set(this.openSessions.map(s => s.id));
    for (const [id, hiddenAt] of [...this.stoppedLiveIds]) {
      if (!liveIds.has(id) || now - hiddenAt > HIDDEN_TTL_MS) this.stoppedLiveIds.delete(id);
    }
    for (const [task, timer] of [...this.taskDeleteTimers]) {
      // A Stop & Delete block may hold nothing but its live rows.
      if (!aliveTasks.has(task) && !(this.stopDeleteTasks.has(task) && this.hasLiveSession(task))) {
        clearTimeout(timer);
        this.taskDeleteTimers.delete(task);
      }
    }
  }

  // ─── Refused by the daemon ─────────────────────────────────────────────

  /** The daemon refused an action on this entry, session or ticket: it comes back now. */
  public rollback(id: string): void {
    this.dropOverride(id);
    this.hiddenIds.delete(id);
    this.sesHiddenIds.delete(id);
    this.stoppedLiveIds.delete(id);
    if (this.hiddenTasks.delete(id)) {
      for (const s of this.openSessions) {
        if ((s.task ?? '—') === id) this.stoppedLiveIds.delete(s.id);
      }
    }
    this.recomputeLive();
  }

  // ─── Pending patches ────────────────────────────────────────────────────

  private commitPatch(id: string, patch: ManualEntryPatch): void {
    this.overrideEntry(id, patch);
    this.patchCommitted.emit({ id, patch });
  }

  private overrideEntry(id: string, patch: ManualEntryPatch): void {
    this.pending.set(id, { ...this.pending.get(id), ...patch });
    const old = this.pendingTimers.get(id);
    if (old) clearTimeout(old);
    this.pendingTimers.set(id, setTimeout(() => {
      this.pending.delete(id);
      this.pendingTimers.delete(id);
      this.recomputeLive();
    }, PENDING_TTL_MS));
  }

  private dropOverride(id: string): void {
    const timer = this.pendingTimers.get(id);
    if (timer) clearTimeout(timer);
    this.pendingTimers.delete(id);
    this.pending.delete(id);
  }

  // Drop overrides the server data now reflects (or whose entry is gone).
  private reconcilePending(): void {
    for (const [id, patch] of [...this.pending]) {
      const e = this.entries.find(x => x.id === id);
      const confirmed = !e
        || ((patch.minutes === undefined || e.minutes === patch.minutes)
          && (patch.activity === undefined || e.activity === patch.activity)
          && (patch.description === undefined || e.description === patch.description));
      if (confirmed) this.dropOverride(id);
    }
  }

  // ─── Stepper (fresh row) ───────────────────────────────────────────────

  step(delta: number): void {
    if (this.freshMinutes === null) return;
    const next = Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, this.freshMinutes + delta));
    if (next !== this.freshMinutes) {
      this.freshMinutes = next;
      this.recomputeLive();
    }
    this.armFreeze();
  }

  // Wheel on the fresh row's time — the only rows whose time spins outside
  // edit. Non-fresh rows keep the wheel for the feed's scroll.
  onFreshWheel(e: ManualEntry, ev: WheelEvent): void {
    if (!this.isFresh(e)) return;
    ev.preventDefault();
    this.step(ev.deltaY < 0 ? STEP_MINUTES : -STEP_MINUTES);
  }

  // The manual added row carries the draft wheel when the fresh entry
  // folded into it — the aggregate's number spins, the diff is the fresh
  // entry's own minutes.
  foldedHasFresh(b: TicketBlock): boolean {
    return this.freshMinutes !== null && b.folded.some(e => e.id === this.freshId);
  }

  onFoldedWheel(b: TicketBlock, ev: WheelEvent): void {
    if (!this.foldedHasFresh(b)) return;
    ev.preventDefault();
    this.step(ev.deltaY < 0 ? STEP_MINUTES : -STEP_MINUTES);
  }

  private armFreeze(): void {
    if (this.freezeTimer) clearTimeout(this.freezeTimer);
    this.freezeTimer = setTimeout(() => this.freeze(), FRESH_WINDOW_MS);
  }

  // Draft window over: commit the minutes diff (single PATCH, held as an
  // optimistic override) and return the row to its static form.
  private freeze(): void {
    if (this.freezeTimer) { clearTimeout(this.freezeTimer); this.freezeTimer = null; }
    if (this.freshId !== null && this.freshMinutes !== null
        && this.freshBase !== null && this.freshMinutes !== this.freshBase) {
      this.commitPatch(this.freshId, { minutes: this.freshMinutes });
    }
    if (this.freshId !== null) this.popDelayMs.delete(this.freshId); // a finished entrance's offset
    this.freshId = null;
    this.freshMinutes = null;
    this.freshBase = null;
    this.landedId = null;
    this.recomputeLive();
  }

  // ─── The row form — inline edit (menu / double-click) and the Add time draft ─

  onRowDblClick(e: ManualEntry): void {
    if (!this.canEdit(e) || this.actionPending || this.readOnly || this.editingId === e.id
        || this.isDeleted(e) || this.taskDeleted(e.task) || this.openConflict(e) !== null || this.resolvedNote(e) !== null) return;
    this.draftTask = null;
    if (this.sheet) this.openTasks.add(e.task);
    this.editingId = e.id;
    this.editMinutes = this.rowMinutes(e);
    // Under a timer the record's time moves on while the form is open, and a
    // rounded one shows another number than the record holds: the number is
    // "changed" only against what the form showed when it opened.
    this.editBaseMinutes = this.timerOf(e) !== null || this.editMinutes !== this.displayMinutes(e) ? this.editMinutes : null;
    this.editActivity = this.displayActivity(e);
    this.editPinnedActivity = this.editActivity;
    this.editDescription = this.displayDescription(e);
    // Focus once the form morph renders. The description — no select() on
    // the frameless time (the highlight box reads as a glitch there).
    this.focusForm('.le-desc');
  }

  // Add time / New timer: a new row born as its own form at the foot of the card.
  private openDraft(task: string, timer: boolean = false): void {
    if (this.actionPending || this.taskDeleted(task)) return;
    if (this.sheet) this.openTasks.add(task); // the saved row lands in sight
    this.editingId = null;
    this.draftTimer = timer;
    this.editPinnedActivity = '';
    const options = this.activityOptions;
    this.editActivity = (options.find(a => a.value === DEVELOPMENT_ACTIVITY) ?? options[0])?.value ?? DEVELOPMENT_ACTIVITY;
    this.editDescription = '';
    this.editMinutes = DRAFT_MINUTES;
    this.draftTask = task;
    this.focusForm('.le-desc');
  }

  private focusForm(selector: string): void {
    setTimeout(() => {
      this.host.nativeElement.querySelector<HTMLInputElement>(`.wl.editing ${selector}`)?.focus();
    }, 80);
  }

  cancelForm(): void {
    this.editingId = null;
    this.draftTask = null;
    this.draftTimer = false;
  }

  private addedRecordOf(task: string): ManualEntry | undefined {
    return this.entries.find(e => e.task === task && e.added === true && !this.isDeleted(e) && !this.hiddenIds.has(e.id));
  }

  /**
   * A Log cloud entry on its way to the daemon. Its row stands in the feed
   * at once (the card is born when the ticket has none); a bare Development
   * add has no row — the manual added record it pours into grows instead.
   */
  public holdLanding(entry: ManualEntryInput, summary: string): void {
    if (summary) this.heldSummaries.set(entry.task, summary);
    if (this.draftMerging) this.endPendingFold();
    const added = isBareDevelopment(entry) ? this.addedRecordOf(entry.task) : undefined;
    if (added) {
      this.heldMergeId = added.id;
      this.overrideEntry(added.id, { minutes: this.displayMinutes(added) + entry.minutes });
      this.recomputeLive();
      return;
    }
    // A bare row lands as the manual added row, which has no entrance.
    this.showPending(entry, !isBareDevelopment(entry));
  }

  // Lands as a new manual added row — and reads as one meanwhile.
  get pendingBare(): boolean {
    return this.draftPending !== null && isBareDevelopment(this.draftPending) && !this.draftMerges;
  }

  private showPending(entry: ManualEntryInput, enters: boolean, timer: boolean = false): void {
    const added = this.addedRecordOf(entry.task);
    this.draftPending = entry;
    this.pendingTimer = timer;
    this.draftMerges = isBareDevelopment(entry) && added !== undefined;
    this.mergeBase = added?.minutes ?? 0;
    this.pendingEnters = enters;
    this.pendingShownAt = Date.now();
    this.pendingAt = new Date().toISOString();
    this.recomputeLive();
  }

  // The refresh carrying the entry takes the pending row's place: the new
  // entry is in the data, or the manual added record it pours into has grown.
  private landPending(): void {
    if (this.draftPending === null || this.draftMerging || this.landedId === null) return;
    const landed = this.entries.find(e => e.id === this.landedId);
    if (!landed || (this.draftMerges && landed.minutes === this.mergeBase)) return;
    if (this.draftMerges) {
      this.foldPendingRow();
      return;
    }
    // Mid-entrance, the entry plays the rest of the row-in (negative delay).
    const elapsed = Date.now() - this.pendingShownAt;
    if (this.pendingEnters && elapsed < POP_ANIM_MS) {
      this.landedId = null;
      this.popDelayMs.set(landed.id, -elapsed);
    }
    this.draftPending = null;
  }

  private dropUnlanded(): void {
    // A timer's bare row lands on the record without a description: no
    // minutes grow there, so the action's end folds it away.
    if (this.draftPending !== null && !this.draftMerging && this.pendingTimer && this.draftMerges) this.foldPendingRow();
    else if (this.draftPending !== null && !this.draftMerging) this.draftPending = null;
    if (this.heldMergeId !== null) {
      this.dropOverride(this.heldMergeId);
      this.heldMergeId = null;
    }
    this.recomputeLive();
  }

  private foldPendingRow(): void {
    this.draftMerging = true;
    this.mergeTimer = setTimeout(() => this.endPendingFold(), REMOVE_ANIM_MS);
  }

  private endPendingFold(): void {
    if (this.mergeTimer !== null) clearTimeout(this.mergeTimer);
    this.mergeTimer = null;
    this.draftMerging = false;
    this.draftPending = null;
  }

  // Description is required for everything but Development (daemon rule);
  // clearing it on a Development row is a legal explicit edit.
  get editDescNeeded(): boolean {
    return (this.editingId !== null || this.draftTask !== null)
      && this.editDescription.trim() === ''
      && this.editActivity !== DEVELOPMENT_ACTIVITY;
  }

  // null = the Add time draft.
  saveForm(e: ManualEntry | null): void {
    if (this.actionPending) return;
    if (e ? this.editingId !== e.id : this.draftTask === null) return;
    if (this.editDescNeeded) {
      this.host.nativeElement.querySelector<HTMLInputElement>('.le-desc')?.focus();
      return;
    }
    const description = this.editDescription.trim();
    if (!e && this.draftTimer) {
      const task = this.draftTask as string;
      this.draftTask = null;
      this.draftTimer = false;
      if (this.draftMerging) this.endPendingFold();
      this.showPending({ task, minutes: 0, description, activity: this.editActivity }, false, true);
      this.timerNewRequested.emit({ task, activity: this.editActivity, description });
      return;
    }
    if (!e) {
      const task = this.draftTask as string;
      this.draftTask = null;
      if (this.editMinutes <= 0) return;
      if (this.draftMerging) this.endPendingFold();
      // Bare Development lands on the ticket's manual added record — the
      // daemon's rule; a described one becomes an entry of its own.
      const entry: ManualEntryInput = { task, minutes: this.editMinutes, description, activity: this.editActivity };
      this.showPending(entry, false);
      this.entryAdded.emit(entry);
      return;
    }
    const patch: ManualEntryPatch = {};
    if (this.editMinutes !== (this.editBaseMinutes ?? this.displayMinutes(e))) (patch as { minutes?: number }).minutes = this.editMinutes;
    if (this.editActivity !== this.displayActivity(e)) (patch as { activity?: string }).activity = this.editActivity;
    if (description !== this.displayDescription(e)) (patch as { description?: string }).description = description;
    this.editingId = null;
    if (Object.keys(patch).length === 0) return;
    this.commitPatch(e.id, patch);
    this.recomputeLive();
  }

  // ─── Session rows ───────────────────────────────────────────────────────

  isClosedSession(s: SessionDetail): boolean {
    return !!s.closedBy;
  }

  // The left cell is the row's anchor: its menu grows from under it.
  onSessionMenu(s: SessionDetail, anchor: HTMLElement): void {
    if (this.actionPending || this.readOnly) return;
    if (s.closedBy) {
      if (this.sessionDeleted(s) || this.taskDeleted(s.task ?? '—')) return;
      toggleAnchoredMenu(anchor, () => [
        { icon: CTX_ICON.x, label: 'Delete tracking', danger: true, action: () => this.deleteSessionRow(s) },
        ...this.branchRows(s),
      ]);
      return;
    }
    toggleAnchoredMenu(anchor, () => this.liveSessionMenu(s, anchor));
  }

  // Tracking: Pause · Stop · Mode ›. Paused: Resume · Stop · Mode › (the mode
  // changes under the pause, the session stays paused). Waiting: Stop · Mode ›
  // — a manual resume there is a no-op, the evaluator re-pauses on the next tick.
  private liveSessionMenu(s: SessionDetail, anchor: HTMLElement): readonly CtxMenuEntry[] {
    const state = sessionRowState(s);
    const mode = this.speedPills.find(o => o.key === s.sensitivity)?.label ?? '—';
    return [
      ...(state === 'tracking'
        ? [{ icon: CTX_ICON.pause, label: 'Pause', hint: this.pauseHint(s), action: (): void => this.selectPill(s, 'pause') }] : []),
      // Not via the sensitivity API: that pins the mode as a per-repo override.
      ...(state === 'paused'
        ? [{ icon: CTX_ICON.play, label: 'Resume', action: (): void => this.selectPill(s, 'resume') }] : []),
      { icon: CTX_ICON.stop, label: 'Stop', action: (): void => this.stopSessionRow(s) },
      { icon: CTX_ICON.mode, label: 'Mode', hint: mode, nav: 'go' as const,
        action: (): void => openAnchoredMenu(anchor, this.modeMenu(s, anchor)) },
      ...this.branchRows(s),
    ];
  }

  // What pausing by hand would pre-empt: the time left before the idle
  // auto-pause, were nothing else to happen.
  private pauseHint(s: SessionDetail): string | undefined {
    if (s.pauseEtaMs === null || s.pauseEtaMs === undefined) return undefined;
    return `${this.formatDurationHm(Math.max(s.pauseEtaMs, 60_000))} to auto-pause`;
  }

  private modeMenu(s: SessionDetail, anchor: HTMLElement): readonly CtxMenuEntry[] {
    return [
      { icon: CTX_ICON.back, label: 'Back', nav: 'back' as const,
        action: (): void => openAnchoredMenu(anchor, this.liveSessionMenu(s, anchor)) },
      { separator: true },
      ...this.speedPills.map(o => ({
        // The empty icon keeps the gutter, so the ✓ row stays aligned.
        icon: o.key === s.sensitivity ? CTX_ICON.check : CTX_ICON.none,
        label: o.label,
        hint: o.hint,
        // Setting a mode resumes a manual pause — a paused session asks the
        // daemon to keep it.
        action: (): void => { if (o.key !== s.sensitivity) this.selectPill(s, o.key, sessionRowState(s) === 'paused'); },
      })),
    ];
  }

  private stopSessionRow(s: SessionDetail): void {
    if (this.actionPending) return;
    this.sessionStopRequested.emit(s.id);
  }

  private selectPill(session: SessionDetail, pill: SensitivityPill, keepPause = false): void {
    if (this.actionPending) return;
    this.pillSelected.emit({ session, pill, ...(keepPause ? { keepPause } : {}) });
  }

  // The branch closes every session menu — read it whole, click to copy.
  private branchRows(s: SessionDetail): readonly CtxMenuEntry[] {
    if (!s.branch) return [];
    return [
      { separator: true },
      { branch: s.branch, copyIcon: CTX_ICON.copy, copiedIcon: CTX_ICON.check },
    ];
  }

  // ─── Tracked deletes (session line ✕ / whole block) — entry-row undo twin ─

  sessionDeleted(s: SessionDetail): boolean {
    return this.sesDeleteTimers.has(s.id) || this.sesRemovingIds.has(s.id);
  }

  deleteSessionRow(s: SessionDetail): void {
    if (this.sessionDeleted(s)) return;
    // The last line of the block's last row — the card's delete.
    if (!this.blockHasOtherSessionContent(s)) {
      this.deleteTaskCard(s.task ?? '—');
      return;
    }
    this.sesDeleteTimers.set(s.id, setTimeout(() => this.startSessionRemove(s.id), UNDO_WINDOW_MS));
    this.recomputeLive();
  }

  undoSessionDelete(s: SessionDetail): void {
    const timer = this.sesDeleteTimers.get(s.id);
    if (!timer) return;
    clearTimeout(timer);
    this.sesDeleteTimers.delete(s.id);
    this.recomputeLive();
  }

  private startSessionRemove(id: string): void {
    this.sesDeleteTimers.delete(id);
    this.sesRemovingIds.add(id);
    const commit = (): void => {
      this.sesRemovingIds.delete(id);
      this.sesRemoveTimers.delete(id);
      this.sesHiddenIds.set(id, Date.now());
      this.sessionDeleteCommitted.emit(id);
    };
    const s = this.closedSessions.find(x => x.id === id);
    if (s && !this.blockHasOtherSessionContent(s)) {
      this.foldCardThen(s.task ?? '—', commit);
      return;
    }
    this.sesRemoveTimers.set(id, setTimeout(commit, REMOVE_ANIM_MS));
  }

  private blockHasOtherSessionContent(session: SessionDetail): boolean {
    const task = session.task ?? '—';
    const hasEntry = this.entries.some(e =>
      e.task === task && !this.hiddenIds.has(e.id) && !this.removingIds.has(e.id));
    const hasOtherSession = this.closedSessions.some(s =>
      s.id !== session.id && (s.task ?? '—') === task
      && !this.sesHiddenIds.has(s.id) && !this.sesRemovingIds.has(s.id));
    return hasEntry || hasOtherSession || this.hasLiveSession(task);
  }

  // A running session holds its card open: the block never folds under it.
  private hasLiveSession(task: string): boolean {
    return this.openSessions.some(s => (s.task ?? '—') === task);
  }

  taskDeleted(task: string): boolean {
    return this.taskDeleteTimers.has(task) || this.removingTasks.has(task);
  }

  private deleteTaskCard(task: string, stopLive = false): void {
    if (this.taskDeleted(task)) return;
    if (stopLive) this.stopDeleteTasks.add(task);
    for (const e of this.entries) {
      if (e.task === task) this.pauseTimerOf(e);
    }
    this.taskDeleteTimers.set(task, setTimeout(() => this.startTaskRemove(task), UNDO_WINDOW_MS));
    this.recomputeLive();
  }

  undoTaskDelete(task: string, ev: MouseEvent): void {
    ev.stopPropagation();
    const timer = this.taskDeleteTimers.get(task);
    if (!timer) return;
    clearTimeout(timer);
    this.taskDeleteTimers.delete(task);
    this.stopDeleteTasks.delete(task);
    this.recomputeLive();
  }

  private startTaskRemove(task: string): void {
    this.taskDeleteTimers.delete(task);
    this.removingTasks.add(task);
    // Blocks have no fixed height cap — measure and fold inline.
    this.collapseCardEl(task);
    this.taskRemoveTimers.set(task, setTimeout(() => {
      this.removingTasks.delete(task);
      this.taskRemoveTimers.delete(task);
      this.hiddenTasks.set(task, Date.now());
      this.cardEl(task)?.removeAttribute('style');
      this.commitTaskDelete(task);
    }, REMOVE_ANIM_MS));
  }

  // Measured inline fold: trackBy keeps the DOM element, so the collapse
  // starts from its real height (a fixed CSS cap would eat the animation).
  private collapseCardEl(task: string): void {
    const el = this.cardEl(task);
    if (!el) return;
    el.style.overflow = 'hidden';
    el.style.maxHeight = `${el.offsetHeight}px`;
    void el.offsetHeight;
    el.style.transition = 'max-height 0.22s ease, opacity 0.18s ease, padding 0.22s ease, margin 0.22s ease';
    el.style.maxHeight = '0';
    el.style.opacity = '0';
    el.style.paddingTop = '0';
    el.style.paddingBottom = '0';
    el.style.marginBottom = '0';
  }

  private cardEl(task: string): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(
      `.blk[data-task="${CSS.escape(task)}"]`);
  }

  // Deleting the block takes every row with it: the daemon's task-delete
  // clears sessions and session-born adds; the block's standalone entries
  // go with the card by their own DELETEs. The taskless block has no ticket
  // key to address — its delete is the sum of its sessions' deletes.
  private commitTaskDelete(task: string): void {
    if (task === '—') {
      for (const s of this.closedSessions) {
        if ((s.task ?? '—') === '—') this.sessionDeleteCommitted.emit(s.id);
      }
    } else if (this.stopDeleteTasks.delete(task) && this.hasLiveSession(task)) {
      const now = Date.now();
      for (const s of this.openSessions) {
        if ((s.task ?? '—') === task) this.stoppedLiveIds.set(s.id, now);
      }
      this.taskStopDeleteCommitted.emit(task);
    } else {
      // The daemon's task-delete addresses tracked material; a block of
      // standalone entries alone has nothing there to delete.
      const hasTracked = this.closedSessions.some(s => (s.task ?? '—') === task)
        || this.entries.some(e => e.task === task && !!e.added);
      if (hasTracked) this.taskDeleteCommitted.emit(task);
    }
    for (const e of this.entries) {
      if (e.task !== task || e.added) continue;
      if (this.removingIds.has(e.id)) continue; // its own pipeline is committing
      const t = this.deleteTimers.get(e.id);
      if (t) { clearTimeout(t); this.deleteTimers.delete(e.id); }
      if (!this.hiddenIds.has(e.id)) {
        this.hiddenIds.set(e.id, Date.now());
        this.deleteCommitted.emit(e.id);
      }
    }
  }

  summaryOfTask(task: string): string {
    return this.issueSummaries[task] || this.heldSummaries.get(task) || '';
  }

  // Tracked time is always Development — that's how it pushes to Tempo.
  readonly developmentActivity = DEVELOPMENT_ACTIVITY;

  // ─── Formatters ────────────────────────────────────────────────────────

  formatDurationHm(ms: number): string {
    const totalMinutes = Math.floor(ms / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
    return `${minutes}m`;
  }

  activityLabel(value: string): string {
    return activityLabel(this.activityTypes, value);
  }

  get activityOptions(): readonly ActivityType[] {
    return activityOptions(this.activityTypes, this.activityAllowed, this.editPinnedActivity);
  }
}
