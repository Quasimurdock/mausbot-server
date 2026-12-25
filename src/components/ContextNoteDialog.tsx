import { useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

import { intlLocale, t } from "@/lib/i18n";
import { localizedRelativeTime } from "@/lib/relative-time";
import type { ContextMemoryBrief } from "../../shared/context-management";
import { ChatMarkdown } from "./ChatMarkdown";

const FRONTMATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

/** The markdown body of a session note, without its `---` frontmatter block. */
export function noteBody(markdown: string): string {
  return markdown.replace(FRONTMATTER, "").trim();
}

/** The whole session note in a dialog of its own: the composer's popover keeps to a one-line Goal and Next step. */
export function ContextNoteDialog({ memory, windowNumber, onClose }: { memory: ContextMemoryBrief; windowNumber?: number; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => onCloseRef.current(), []);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ) ?? [])];
      if (focusable.length === 0) {
        event.preventDefault();
        dialogRef.current?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      previousFocus?.focus();
    };
  }, [close]);

  const body = noteBody(memory.full ?? "");
  const updated = memory.updatedAt > 0 ? localizedRelativeTime(memory.updatedAt, intlLocale()) : "";
  const meta = [
    windowNumber !== undefined ? t("contextMenu.window", { n: windowNumber }) : "",
    updated ? t("contextMenu.memoryUpdated", { when: updated }) : "",
    memory.model ? t("contextMenu.noteModel", { model: memory.model }) : "",
  ].filter(Boolean);
  return createPortal(
    <div data-context-note-backdrop className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="context-note-title" tabIndex={-1} data-context-note-dialog
        className="animate-pop-in flex max-h-[min(760px,calc(100dvh-2rem))] w-full max-w-[720px] flex-col overflow-hidden rounded-2xl border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none">
        <header className="flex items-start justify-between gap-4 border-b border-hairline/40 px-6 pb-4 pt-5 sm:px-8">
          <div className="min-w-0">
            <h2 id="context-note-title" className="text-[20px] font-semibold tracking-[-0.01em] text-ink">{t("contextMenu.noteTitle")}</h2>
            <p data-context-note-meta className="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] leading-4 text-ink-tertiary">
              {meta.map((part, index) => <span key={index}>{part}</span>)}
              {memory.stale && <span className="text-warning">{t("contextMenu.memoryStale")}</span>}
            </p>
          </div>
          <button type="button" onClick={close} aria-label={t("common.close")}
            className="flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink">
            <X size={19} />
          </button>
        </header>
        <div data-context-note-body className="min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8 sm:py-6">
          {body ? <ChatMarkdown text={body} /> : <p className="text-[13px] text-ink-secondary">{t("contextMenu.noteEmpty")}</p>}
        </div>
      </div>
    </div>,
    document.body,
  );
}