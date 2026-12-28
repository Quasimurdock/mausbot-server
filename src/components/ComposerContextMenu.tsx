import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ChevronRight, RotateCcw, Shrink } from "lucide-react";

import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { canCompactConversation, compactedSinceReading } from "@/lib/context-warning";
import {
  contextReading, contextRowLabel, contextRows, readingFromManagement, roomContextReadings,
  thresholdScales, toneForThresholds, windowThresholds, type ContextReading, type ContextRow, type ContextScaleTick,
} from "@/lib/context-usage";
import { intlLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { localizedRelativeTime } from "@/lib/relative-time";
import { formatTokens, type ContextTone } from "@/lib/usage";
import type { LocaleKey } from "@/locales";
import { api } from "@/state/api";
import { visibleMessages, type Bot, type Group, type Message } from "@/state/store";
import type { ContextBreakdown } from "../../shared/context-breakdown";
import type { ContextLineAction, ContextManagementStatus, ContextThresholds } from "../../shared/context-management";
import { ContextNoteDialog } from "./ContextNoteDialog";
import { returnFocusToComposer } from "./AskCard";
import { useContextAction } from "./ContextWarning";
import { MENU_ICON, MENU_LABEL, MENU_NOTE, MENU_ROW, MENU_SEPARATOR, MENU_SHEET } from "./menu-recipe";
import { ShortcutHint } from "./ShortcutHint";

const TONE_INK: Record<ContextTone, string> = { quiet: "", warning: "text-warning", danger: "text-danger" };
const TONE_FILL: Record<ContextTone, string> = { quiet: "bg-ink-tertiary", warning: "bg-warning", danger: "bg-danger" };
const PANEL_WRAP = "min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain";
const WRAP_LABEL = `${MENU_LABEL} h-auto min-h-6 items-start whitespace-normal py-0.5`;
const WRAP_NOTE = `${MENU_NOTE} text-pretty break-words`;
const ACTION_KEY: Record<ContextLineAction, LocaleKey> = {
  "idle-compact": "contextMenu.action.idleCompact", "steer-hint": "contextMenu.action.steerHint",
  "pre-turn-compact": "contextMenu.action.preTurnCompact", "final-turn": "contextMenu.action.finalTurn",
};
const TICK_ACTION: Record<ContextScaleTick["line"], ContextLineAction> = { quiet: "idle-compact", steer: "steer-hint", hard: "pre-turn-compact" };

/** What a mark on the meter stands for: where the line sits and the step the ladder takes there. */
function tickHint(tick: ContextScaleTick): string {
  return t("contextMenu.tickHint", { percent: Math.round(tick.percent), action: t(ACTION_KEY[TICK_ACTION[tick.line]]) });
}

/** lucide's Gauge with its needle at the level: empty at the dial's left end, full at its right. With no reading the
 * needle rests where the plain icon's does, so the button is the same control before and after the first message. */
function ContextGauge({ percent }: { percent?: number }) {
  const angle = percent === undefined ? 45 : -120 + 2.4 * Math.min(100, Math.max(0, percent));
  return (
    <svg aria-hidden="true" data-context-gauge={percent ?? ""} width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.34 19a10 10 0 1 1 17.32 0" />
      <path d="M12 14V8.34" transform={`rotate(${angle} 12 14)`} />
    </svg>
  );
}

function tokensLine(reading: ContextReading): string {
  return reading.window
    ? t("contextMenu.tokensOfWindow", { tokens: formatTokens(reading.tokens), window: formatTokens(reading.window) })
    : t("contextMenu.tokens", { tokens: formatTokens(reading.tokens) });
}

function Meter({ reading, name, detailed, thresholds }: { reading: ContextReading; name?: string; detailed: boolean; thresholds?: Pick<ContextThresholds, "quiet" | "steer" | "hard"> }) {
  const [hovered, setHovered] = useState<ContextScaleTick["line"] | null>(null);
  const tokens = detailed || !name ? tokensLine(reading) : "";
  const mark = reading.estimated ? "≈" : "";
  const used = reading.percent === undefined ? `${mark}${tokens}` : `${mark}${t("contextMenu.used", { percent: reading.percent })}`;
  const ticks = thresholds && reading.window ? thresholdScales(reading.window, thresholds) : [];
  const hint = ticks.find((tick) => tick.line === hovered);
  const leave = (line: ContextScaleTick["line"]) => setHovered((current) => (current === line ? null : current));
  return (
    <div data-context-meter={reading.percent ?? ""} className="flex flex-col gap-1.5 px-2 py-1">
      <div className="flex items-baseline gap-3 text-[13px] leading-[18px]">
        <span className={cn("min-w-0 truncate font-medium tabular-nums", TONE_INK[reading.tone] || "text-ink")}>{name ?? used}</span>
        <span className="ms-auto shrink-0 text-[12px] leading-4 tabular-nums text-ink-tertiary">
          {name ? used : detailed && reading.percent !== undefined ? `${mark}${tokens}` : ""}
        </span>
      </div>
      {reading.percent !== undefined && (
        <div data-context-scale={ticks.length ? "" : undefined} className="relative flex h-1 items-center">
          <div aria-hidden="true" className="h-1 w-full overflow-hidden rounded-full bg-ink/[0.08]">
            <div className={cn("h-full rounded-full", TONE_FILL[reading.tone])} style={{ width: `${Math.min(100, reading.percent)}%` }} />
          </div>
          {ticks.map((tick) => (
            <span key={tick.line} data-context-tick={tick.line} role="img" tabIndex={0} aria-label={tickHint(tick)}
              onMouseEnter={() => setHovered(tick.line)} onMouseLeave={() => leave(tick.line)}
              onFocus={() => setHovered(tick.line)} onBlur={() => leave(tick.line)}
              className="absolute top-1/2 z-10 flex h-4 w-4 -translate-x-1/2 -translate-y-1/2 cursor-default items-center justify-center outline-none"
              style={{ left: `${tick.percent}%` }}>
              <span className={cn("rounded-full transition-colors", tick.line === "hard" ? "h-2.5 w-[2px]" : "h-2 w-px",
                hovered === tick.line ? "bg-ink" : tick.line === "hard" ? "bg-ink/60" : "bg-ink/35")} />
            </span>
          ))}
          {hint && (
            <p data-context-tick-hint className="pointer-events-none absolute inset-x-0 top-full z-20 mt-1.5 rounded-lg border border-hairline/60 bg-menu px-2.5 py-1.5 text-[12px] leading-4 text-ink-secondary shadow-lg">
              {tickHint(hint)}
            </p>
          )}
        </div>
      )}
      {name && detailed && reading.percent !== undefined && (
        <div className="min-w-0 truncate text-[12px] leading-4 tabular-nums text-ink-tertiary">{`${mark}${tokens}`}</div>
      )}
    </div>
  );
}

function Breakdown({ rows }: { rows: ContextRow[] }) {
  return (
    <dl data-context-breakdown className="flex flex-col gap-1 px-2 py-1 text-[12px] leading-4">
      {rows.map((row) => (
        <div key={row.id} className="flex items-baseline gap-3">
          <dt className={cn("min-w-0 truncate", row.id === "free" ? "text-ink-tertiary" : "text-ink-secondary")}>{contextRowLabel(row.id)}</dt>
          <dd className="ms-auto shrink-0 tabular-nums text-ink-tertiary">
            {t("contextMenu.rowShare", { tokens: formatTokens(row.tokens), percent: row.percent })}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A reading taken before the conversation was summarized says nothing about its size now. */
function currentContext(bot: Bot, messages: readonly Message[]) {
  return compactedSinceReading(messages) ? undefined : bot.tasks?.find((task) => task.threadId === bot.threadId)?.usage?.context;
}

/** A summary only reaches the engine's session with the next turn, so until that turn has ended the engine still counts
 * the conversation as it was before. */
function summaryNotCounted(messages: readonly Message[], busy: boolean): boolean {
  if (!busy) return compactedSinceReading(messages);
  const summary = messages.findLastIndex((message) => message.kind === "compaction");
  const asked = messages.findLastIndex((message) => message.role === "user");
  return compactedSinceReading(messages.slice(0, Math.max(asked, summary + 1)));
}

const NO_READING: { breakdown: ContextBreakdown | null; management: ContextManagementStatus | null } = { breakdown: null, management: null };
const lastAnswer = new Map<string, { moment: string; breakdown: ContextBreakdown | null; management: ContextManagementStatus | null }>();
const newestRequest = new Map<string, number>();
let requests = 0;

/** The engine's own count and the server's context-management reading, asked for while the panel is open and again
 * whenever a turn starts or ends. The last answer shows until the new one lands; none is asked for or shown between a
 * summary or fresh start and the end of the next turn, and a count taken on one branch of the conversation is dropped
 * when another is picked. */
function useContextBreakdown(bot: Bot | undefined, open: boolean): { breakdown: ContextBreakdown | null; management: ContextManagementStatus | null } {
  const id = bot?.id;
  const threadId = bot?.threadId;
  const busy = Boolean(bot?.busy);
  const messages = bot ? visibleMessages(bot) : [];
  const slot = `${id}:${threadId ?? ""}`;
  const withheld = summaryNotCounted(messages, busy);
  const leaf = messages.at(-1)?.id;
  const [path, setPath] = useState({ slot, leaf, switches: 0 });
  if (path.slot !== slot || path.leaf !== leaf) {
    // A message that is still in the conversation but no longer shown means another branch was picked.
    const switched = path.slot === slot && !messages.some((message) => message.id === path.leaf) && Boolean(bot?.messages.some((message) => message.id === path.leaf));
    setPath({ slot, leaf, switches: path.slot === slot ? path.switches + Number(switched) : 0 });
  }
  const moment = `${messages.filter((message) => message.kind === "compaction").length}:${withheld}:${path.switches}`;
  const [answer, setAnswer] = useState<{ slot: string; moment: string; breakdown: ContextBreakdown | null; management: ContextManagementStatus | null } | null>(null);
  useEffect(() => {
    if (!path.switches) return;
    lastAnswer.delete(slot);
    newestRequest.delete(slot);
  }, [slot, path.switches]);
  useEffect(() => {
    if (withheld) {
      lastAnswer.delete(slot);
      newestRequest.delete(slot);
    }
    if (!open || !id || !threadId || withheld) return;
    let current = true;
    const request = ++requests;
    newestRequest.set(slot, request);
    void api<{ breakdown: ContextBreakdown | null; management: ContextManagementStatus | null }>(`/api/bots/${id}/context`, { method: "POST", body: JSON.stringify({ threadId }) })
      .then((reply) => ({ breakdown: reply?.breakdown ?? null, management: reply?.management ?? null }), () => ({ breakdown: null, management: null }))
      .then((value) => {
        if (newestRequest.get(slot) !== request) return;
        if (value.breakdown || value.management) lastAnswer.set(slot, { moment, ...value }); else lastAnswer.delete(slot);
        if (current) setAnswer({ slot, moment, ...value });
      });
    return () => { current = false; };
  }, [open, id, threadId, slot, moment, busy, withheld]);
  if (!open || withheld) return NO_READING;
  if (answer?.slot === slot && answer.moment === moment) return answer;
  const last = lastAnswer.get(slot);
  return last?.moment === moment ? last : NO_READING;
}

type MemoryBrief = NonNullable<ContextManagementStatus["sessionMemory"]>;

function ChatContext({ bot, reading, breakdown, management, detailed, onDone, onOpenNote }: { bot: Bot; reading: ContextReading | null; breakdown: ContextBreakdown | null; management: ContextManagementStatus | null; detailed: boolean; onDone: () => void; onOpenNote: (memory: MemoryBrief, windowNumber?: number) => void }) {
  const compact = useContextAction();
  const fresh = useContextAction();
  const messages = visibleMessages(bot);
  const rows = detailed ? contextRows(breakdown) : null;
  const atFreshStart = messages.at(-1)?.compaction?.fresh === true;
  const idle = !bot.busy && !compact.pending && !fresh.pending && messages.length > 0 && !atFreshStart && !bot.switchingTo;
  const memory = management?.sessionMemory ?? null;
  const until = management?.thrash?.cooling ? management.thrash.until : undefined;
  const cooling = until === undefined ? null : t("contextMenu.thrashCooling", { time: new Date(until).toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" }) });
  const updated = memory && memory.updatedAt > 0 ? localizedRelativeTime(memory.updatedAt, intlLocale()) : "";
  return (
    <>
      <div className={`${MENU_LABEL} w-full justify-between gap-3`}>
        <span>{t("contextMenu.title")}</span>
        {management && <span data-context-window className="pb-0.5 text-[12px] font-normal tabular-nums leading-4 text-ink-tertiary">{t("contextMenu.window", { n: management.windowState.number })}</span>}
      </div>
      {reading ? <Meter reading={reading} detailed={detailed} thresholds={management?.thresholds} /> : <p className={WRAP_NOTE}>{t("contextMenu.empty")}</p>}
      {management?.fold && management.fold.folded > 0 && (
        <p data-context-fold className={WRAP_NOTE}>{t("contextMenu.fold", { count: management.fold.folded, tokens: formatTokens(management.fold.tokensSaved) })}</p>
      )}
      {memory && (
        <button type="button" data-context-memory title={t("contextMenu.memoryOpen")} onClick={() => onOpenNote(memory, management?.windowState.number)}
          className="group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-start text-[12px] leading-4 hover:bg-ink/[0.06] focus-visible:bg-ink/[0.06]">
          <span className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
            <span className="text-ink-tertiary">{t("contextMenu.memoryGoal")}</span>
            <span className="min-w-0 truncate text-ink">{memory.goal || "—"}</span>
            <span className="text-ink-tertiary">{t("contextMenu.memoryNext")}</span>
            <span className="min-w-0 truncate text-ink">{memory.nextStep || "—"}</span>
            <span data-context-memory-open className="col-span-2 min-w-0 truncate text-ink-tertiary">
              {[updated ? t("contextMenu.memoryUpdated", { when: updated }) : "", memory.stale ? t("contextMenu.memoryStale") : ""].filter(Boolean).join(" · ")}
            </span>
          </span>
          <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
        </button>
      )}
      {management?.newContext?.requested && (
        <p data-context-new-context className={WRAP_NOTE}>
          {t("contextMenu.newContext")}{management.newContext.reason ? ` · ${management.newContext.reason}` : ""}
        </p>
      )}
      {cooling && <p data-context-thrash className={WRAP_NOTE}>{cooling}</p>}
      {rows && <Breakdown rows={rows} />}
      {detailed && breakdown?.autoCompact === true && <p className={WRAP_NOTE}>{t("contextMenu.providerCompacts")}</p>}
      <div className={MENU_SEPARATOR} />
      <button type="button" data-context-compact className={MENU_ROW} disabled={compact.pending || fresh.pending || !canCompactConversation(bot, messages)}
        title={cooling ?? t(bot.busy ? "contextWarning.busy" : "contextMenu.compactHint")}
        onClick={() => compact.run(`/api/bots/${bot.id}/compact`, { threadId: bot.threadId })}>
        <Shrink size={16} className={MENU_ICON} />
        <span className="min-w-0 truncate">{compact.pending ? t("contextWarning.compacting") : t("contextMenu.compact")}</span>
      </button>
      <button type="button" data-context-fresh className={MENU_ROW} disabled={!idle}
        title={t(bot.busy ? "contextWarning.busy" : "chat.startFresh.hint")}
        aria-keyshortcuts="Meta+Shift+K Control+Shift+K"
        onClick={() => { fresh.run(`/api/bots/${bot.id}/start-fresh`, { threadId: bot.threadId }); onDone(); }}>
        <RotateCcw size={16} className={MENU_ICON} />
        <span className="min-w-0 truncate">{t("chat.startFresh")}</span>
        <span className="ms-auto"><ShortcutHint id="start-fresh" /></span>
      </button>
    </>
  );
}

function RoomContext({ group, members, detailed }: { group: Group; members: readonly Bot[]; detailed: boolean }) {
  const { pending, run } = useContextAction();
  const [target, setTarget] = useState<string | null>(null);
  const readings = roomContextReadings(group, members);
  return (
    <>
      <div className={WRAP_LABEL}>{t("contextMenu.roomTitle")}</div>
      {!readings.length && <p className={WRAP_NOTE}>{t("contextMenu.roomEmpty")}</p>}
      {readings.map(({ bot, reading, requested }) => {
        const thresholds = reading.window ? windowThresholds(reading.window) : undefined;
        return (
          <div key={bot.id} data-context-member={bot.id} className="flex flex-col">
            <Meter reading={reading} name={bot.name} detailed={detailed} thresholds={thresholds} />
            {requested
              ? <p className={WRAP_NOTE}>{t("contextWarning.roomRequested")}</p>
              : <button type="button" data-context-compact className={MENU_ROW} disabled={pending} title={t("contextWarning.roomHint")}
                onClick={() => { setTarget(bot.id); run(`/api/groups/${group.id}/members/${bot.id}/compact`, {}); }}>
                <Shrink size={16} className={MENU_ICON} />
                <span className="min-w-0 truncate">{pending && target === bot.id ? t("contextWarning.compacting") : t("contextMenu.compact")}</span>
              </button>}
          </div>
        );
      })}
    </>
  );
}

export function ComposerContextMenu({ bot, group, members, className, hidden = false, handle }: { bot?: Bot; group?: Group; members?: readonly Bot[]; className?: string; /** No button: only /context opens it. */ hidden?: boolean; handle?: Ref<{ open: () => void }> }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState<{ memory: MemoryBrief; windowNumber?: number } | null>(null);
  useImperativeHandle(handle, () => ({ open: () => setOpen(true) }), []);
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); if (hidden) returnFocusToComposer(); else trigger.current?.focus(); };
  const openNote = (memory: MemoryBrief, windowNumber?: number) => {
    setOpen(false);
    trigger.current?.focus();
    setNote({ memory, ...(windowNumber !== undefined ? { windowNumber } : {}) });
  };
  const advanced = useAdvancedMode();
  usePopoverDismiss(open, root, close);
  useEffect(() => {
    if (open) panel.current?.focus();
  }, [open]);
  const { breakdown, management } = useContextBreakdown(group ? undefined : bot, open);
  if (!bot && !group) return null;
  const context = bot && currentContext(bot, visibleMessages(bot));
  const fullest = group
    ? roomContextReadings(group, members ?? []).map((entry) => entry.reading).sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))[0]
    : readingFromManagement(management) ?? contextReading(breakdown?.tokens, breakdown?.window) ?? contextReading(context?.tokens, context?.window);
  const name = fullest?.percent === undefined ? t("contextMenu.title") : t("contextMenu.button", { percent: fullest.percent });
  // Closed, the control colours itself by the same ladder the panel draws: the server's lines when it has them, else the window's.
  const tone = fullest && fullest.window ? toneForThresholds(fullest.tokens, management?.thresholds ?? windowThresholds(fullest.window)) : fullest?.tone;
  return (
    <span ref={root} data-composer-context className={hidden ? "absolute inset-y-0 end-0" : "relative flex shrink-0"}>
      {!hidden && <button ref={trigger} type="button" aria-label={name} title={name} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn("flex shrink-0 items-center justify-center rounded-full", className, tone && TONE_INK[tone], open && "bg-ink/[0.09] text-ink")}>
        <ContextGauge percent={fullest?.percent} />
      </button>}
      {open && (
        <div ref={panel} role="dialog" tabIndex={-1} aria-label={t("contextMenu.title")} data-context-panel
          className={cn("animate-menu-in absolute bottom-full end-0 z-50 mb-2 max-h-[min(28rem,calc(100dvh-8rem))] w-72 min-w-0 max-w-[calc(100vw-1.5rem)] outline-none", PANEL_WRAP, MENU_SHEET)}>
          {group ? <RoomContext group={group} members={members ?? []} detailed={advanced} /> : bot && <ChatContext bot={bot} reading={fullest ?? null} breakdown={breakdown} management={management} detailed={advanced} onDone={close} onOpenNote={openNote} />}
        </div>
      )}
      {note && <ContextNoteDialog memory={note.memory} windowNumber={note.windowNumber} onClose={() => setNote(null)} />}
    </span>
  );
}
