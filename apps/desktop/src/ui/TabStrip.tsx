import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { TabsView } from "../shared/bridge.ts";
import type { TabTitle } from "../shared/tabTitle.ts";
import { downloadSentence } from "./downloadSentence.ts";
import { Bubble } from "./Bubble.tsx";
import { localeOf, messages, type TabsText } from "./messages.ts";
import { StripLabel } from "./StripLabel.tsx";
import {
  clampedOffset,
  dropIndex,
  edgeScroll,
  reordered,
  stepAside,
  type Slot,
} from "./tabDrag.ts";
import { followState } from "./followState.ts";

// The strip of the main window's tabs (?view=tabs, #82 variant A): Back, Forward, Reload, the tabs,
// a new tab and at the end the label with what the person needs to know (StripLabel.tsx). Tabs
// are named from their address, never their page's title, and only a drag moves one. Without a
// page the strip says so and keeps its label.

const nameParts = (
  title: TabTitle,
  text: TabsText,
): { app: string; place: string | undefined } => ({
  app: title.app === "module" ? (title.module ?? text.apps.lazurio) : text.apps[title.app],
  place: title.place,
});

const fullName = (title: TabTitle, text: TabsText): string => {
  const { app, place } = nameParts(title, text);
  return place === undefined ? app : `${app} · ${place}`;
};

// Small line icons in the text's colour, 16 px.
const icons = {
  back: "M10 3 5 8l5 5",
  forward: "M6 3l5 5-5 5",
  reload: "M13 8a5 5 0 1 1-1.5-3.6M13 3v3h-3",
  plus: "M8 3v10M3 8h10",
  close: "M4.5 4.5l7 7M11.5 4.5l-7 7",
} as const;

function Icon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d={icons[name]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// The sentence about a download, cut to one line with the folder first. Once the file is there,
// the sentence shows it in its folder, where its whole name is.
function DownloadNote({
  note,
  text,
  show,
}: {
  note: NonNullable<TabsView["download"]>;
  text: TabsText;
  show: () => void;
}) {
  const sentence = downloadSentence(text.download[note.phase], note);
  return (
    <div className="tabs__note" role="status" data-download={note.phase}>
      {note.phase === "saved" ? (
        <button
          type="button"
          className="tabs__note-text"
          aria-label={`${sentence}. ${text.download.show}`}
          onClick={show}
        >
          {sentence}
        </button>
      ) : (
        <span className="tabs__note-text">{sentence}</span>
      )}
    </div>
  );
}

// A press on a tab becomes a drag once the pointer has gone this far sideways, so a click with a
// shaky hand stays a click.
const DRAG_THRESHOLD = 4;
// Within this distance of the strip's edge, or past it, a drag scrolls the strip, by at most
// SCROLL_MAX pixels a frame.
const SCROLL_EDGE = 32;
const SCROLL_MAX = 14;

interface Drag {
  readonly id: number;
  readonly pointerId: number;
  // Where the press was, from the left of the strip's content.
  readonly startX: number;
  readonly from: number;
  readonly elements: ReadonlyArray<HTMLElement>;
  readonly slots: ReadonlyArray<Slot>;
  readonly step: number;
  clientX: number;
  started: boolean;
  to: number;
  frame: number | undefined;
  // Stops listening to the window's pointer.
  readonly stop: () => void;
}

export function TabStrip() {
  const [view, setView] = useState<TabsView | null>(null);
  // The tab whose microphone bubble is open, and where its tab begins.
  const [microphone, setMicrophone] = useState<{
    readonly id: number;
    readonly left: number;
    readonly documentId: number;
  } | null>(null);
  const closeMicrophone = useCallback(() => setMicrophone(null), []);
  // A bubble whose tab no longer has the icon (another page, or the tab closed) is closed for good,
  // so a later request of a new page opens nothing by itself (adjusted while rendering).
  if (
    microphone !== null &&
    view !== null &&
    !view.tabs.some(
      (tab) =>
        tab.id === microphone.id &&
        tab.documentId === microphone.documentId &&
        tab.microphone !== undefined,
    )
  ) {
    setMicrophone(null);
  }
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  // The click that ends a drag does not also act on the tab's button.
  const swallowClick = useRef(false);
  useEffect(() => {
    return followState(window.lazurio.tabs.subscribe, window.lazurio.tabs.getState, setView);
  }, []);
  // The tab in front stays in view, however many tabs there are and however narrow the window.
  useEffect(() => {
    const element = strip.current;
    if (element === null) return;
    // Not during a drag, which scrolls the strip itself.
    const reveal = () => {
      if (element.dataset["dragging"] !== undefined) return;
      element
        .querySelector<HTMLElement>(`[data-tab="${view?.active ?? 0}"]`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(element);
    return () => observer.disconnect();
  }, [view]);
  const words = messages[localeOf(navigator.language)];
  const text = words.tabs;
  const command = window.lazurio.tabs.command;
  if (view === null) return <div className="tabs" />;
  const selected = view.tabs.find((tab) => tab.id === microphone?.id);
  if (view.tabs.length === 0) {
    return (
      <div className="tabs" data-page="none">
        {/* As with a page, but with nothing to go to; no new tab either, which needs a page. */}
        <div className="tabs__nav">
          <button type="button" className="tabs__icon" aria-label={text.back} disabled>
            <Icon name="back" />
          </button>
          <button type="button" className="tabs__icon" aria-label={text.forward} disabled>
            <Icon name="forward" />
          </button>
          <button type="button" className="tabs__icon" aria-label={text.reload} disabled>
            <Icon name="reload" />
          </button>
        </div>
        <p className="tabs__none">{text.noPage}</p>
        <StripLabel text={words} room={view.bubbleRoom} />
      </div>
    );
  }
  // Each tab back in its place, the strip as before the drag.
  const endDrag = () => {
    const current = drag.current;
    drag.current = null;
    if (current === null) return;
    current.stop();
    if (current.frame !== undefined) cancelAnimationFrame(current.frame);
    for (const element of current.elements) {
      element.style.transform = "";
      element.classList.remove("is-dragged");
    }
    if (strip.current !== null) delete strip.current.dataset["dragging"];
  };
  // The pointer's place from the left of the strip's content, whatever the strip scrolled.
  const contentX = (element: HTMLElement, clientX: number) =>
    clientX - element.getBoundingClientRect().left + element.scrollLeft;
  const startDrag = (id: number) => (event: ReactPointerEvent<HTMLElement>) => {
    swallowClick.current = false;
    const element = strip.current;
    if (event.button !== 0 || drag.current?.started === true || element === null) return;
    // A new press ends any earlier one that never became a drag.
    endDrag();
    if (
      event.target instanceof Element &&
      event.target.closest(".tabs__close, .tabs__mic") !== null
    ) {
      return;
    }
    const elements = [...element.querySelectorAll<HTMLElement>("[data-tab]")];
    const from = elements.findIndex((tab) => tab.dataset["tab"] === String(id));
    if (from === -1) return;
    const slots = elements.map((tab) => {
      const { left, width } = tab.getBoundingClientRect();
      return { left: contentX(element, left), width };
    });
    const gap = Number.parseFloat(getComputedStyle(element).columnGap) || 0;
    drag.current = {
      id,
      pointerId: event.pointerId,
      startX: contentX(element, event.clientX),
      from,
      elements,
      slots,
      step: (slots[from]?.width ?? 0) + gap,
      clientX: event.clientX,
      started: false,
      to: from,
      frame: undefined,
      stop: () => {
        window.removeEventListener("pointermove", moveDrag);
        window.removeEventListener("pointerup", dropDrag);
        window.removeEventListener("pointercancel", endDrag);
      },
    };
    // The whole strip's pointer, not only the tab's: a quick move leaves the tab before the drag
    // starts, and a press may be let go anywhere.
    window.addEventListener("pointermove", moveDrag);
    window.addEventListener("pointerup", dropDrag);
    window.addEventListener("pointercancel", endDrag);
  };
  // The dragged tab under the pointer and the others out of its way.
  const place = (current: Drag, element: HTMLElement) => {
    const offset = clampedOffset(
      current.slots,
      current.from,
      contentX(element, current.clientX) - current.startX,
    );
    current.to = dropIndex(current.slots, current.from, offset);
    current.elements.forEach((tab, index) => {
      const x =
        index === current.from ? offset : stepAside(index, current.from, current.to, current.step);
      tab.style.transform = x === 0 ? "" : `translateX(${x}px)`;
    });
  };
  // Every frame of a drag: the strip scrolls while the pointer is at its edge, and the tabs follow.
  const follow = () => {
    const current = drag.current;
    const element = strip.current;
    if (current === null || !current.started || element === null) return;
    const { left, right } = element.getBoundingClientRect();
    const by = edgeScroll(current.clientX, left, right, SCROLL_EDGE, SCROLL_MAX);
    if (by !== 0) {
      const before = element.scrollLeft;
      element.scrollLeft = before + by;
      if (element.scrollLeft !== before) place(current, element);
    }
    current.frame = requestAnimationFrame(follow);
  };
  function moveDrag(event: PointerEvent): void {
    const current = drag.current;
    const element = strip.current;
    if (current === null || element === null || event.pointerId !== current.pointerId) return;
    if (!current.started) {
      // The button was let go somewhere the strip did not hear of: the press is over.
      if ((event.buttons & 1) === 0) {
        endDrag();
        return;
      }
      if (Math.abs(event.clientX - current.clientX) < DRAG_THRESHOLD || current.slots.length < 2) {
        return;
      }
      current.started = true;
      const dragged = current.elements[current.from];
      // The dragged tab keeps the pointer wherever it goes; without it, the window still hears it.
      try {
        dragged?.setPointerCapture(event.pointerId);
      } catch {}
      dragged?.classList.add("is-dragged");
      element.dataset["dragging"] = "";
      current.frame = requestAnimationFrame(follow);
    }
    current.clientX = event.clientX;
    place(current, element);
  }
  function dropDrag(event: PointerEvent): void {
    const current = drag.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    if (!current.started) {
      endDrag();
      return;
    }
    swallowClick.current = true;
    const { id, from, to } = current;
    // The new order shows at once, in the same frame the tabs leave their offsets, before the
    // main process confirms it.
    if (to !== from) {
      setView((latest) =>
        latest === null
          ? latest
          : {
              ...latest,
              tabs: reordered(
                latest.tabs,
                latest.tabs.findIndex((tab) => tab.id === id),
                to,
              ),
            },
      );
    }
    endDrag();
    if (to !== from) void command({ _tag: "Move", id, to });
    void command({ _tag: "Activate", id });
  }
  // Escape puts the dragged tab back.
  const cancelOnEscape = (event: ReactKeyboardEvent) => {
    if (event.key !== "Escape" || drag.current?.started !== true) return;
    event.preventDefault();
    swallowClick.current = true;
    endDrag();
  };
  // A middle click closes a tab, as in a browser.
  const closeOnMiddle = (id: number) => (event: ReactMouseEvent) => {
    if (event.button !== 1 || !view.canClose) return;
    event.preventDefault();
    void command({ _tag: "Close", id });
  };
  return (
    <div className="tabs">
      <div className="tabs__nav">
        <button
          type="button"
          className="tabs__icon"
          aria-label={text.back}
          data-action="tab-back"
          disabled={!view.canGoBack}
          onClick={() => void command({ _tag: "Back" })}
        >
          <Icon name="back" />
        </button>
        <button
          type="button"
          className="tabs__icon"
          aria-label={text.forward}
          data-action="tab-forward"
          disabled={!view.canGoForward}
          onClick={() => void command({ _tag: "Forward" })}
        >
          <Icon name="forward" />
        </button>
        <button
          type="button"
          className="tabs__icon"
          aria-label={text.reload}
          data-action="tab-reload"
          onClick={() => void command({ _tag: "Reload" })}
        >
          <Icon name="reload" />
        </button>
      </div>
      <div
        className="tabs__strip"
        role="tablist"
        aria-label={text.strip}
        ref={strip}
        onKeyDown={cancelOnEscape}
      >
        {view.tabs.map((tab) => {
          const { app, place } = nameParts(tab.title, text);
          const name = fullName(tab.title, text);
          const active = tab.id === view.active;
          return (
            <div
              key={tab.id}
              className={`tabs__tab${active ? " is-active" : ""}`}
              data-tab={tab.id}
              onAuxClick={closeOnMiddle(tab.id)}
              onMouseDown={(event) => {
                // No autoscroll on a middle click.
                if (event.button === 1) event.preventDefault();
              }}
              onPointerDown={startDrag(tab.id)}
              onLostPointerCapture={(event) => {
                if (drag.current?.pointerId === event.pointerId) endDrag();
              }}
              onClickCapture={(event) => {
                if (!swallowClick.current) return;
                swallowClick.current = false;
                event.stopPropagation();
                event.preventDefault();
              }}
            >
              <button
                type="button"
                role="tab"
                className="tabs__main"
                aria-selected={active}
                aria-busy={tab.loading}
                onClick={() => void command({ _tag: "Activate", id: tab.id })}
              >
                <span className="tabs__dot" data-loading={tab.loading} aria-hidden="true" />
                <span className="tabs__title">
                  <span className="tabs__app">{app}</span>
                  {place === undefined ? null : <span className="tabs__place"> · {place}</span>}
                </span>
              </button>
              {tab.microphone !== undefined ? (
                <button
                  type="button"
                  className="tabs__mic"
                  data-permission={tab.microphone}
                  aria-label={text.microphone.icon}
                  aria-expanded={microphone?.id === tab.id}
                  data-action="tab-microphone"
                  onClick={(event) => {
                    const left =
                      event.currentTarget.closest(".tabs__tab")?.getBoundingClientRect().left ?? 8;
                    setMicrophone((open) =>
                      open?.id === tab.id ? null : { id: tab.id, left, documentId: tab.documentId },
                    );
                  }}
                >
                  <Microphone allowed={tab.microphone === "allowed"} />
                </button>
              ) : null}
              {view.canClose ? (
                <button
                  type="button"
                  className="tabs__close"
                  aria-label={text.close.replace("{title}", name)}
                  onClick={() => void command({ _tag: "Close", id: tab.id })}
                >
                  <Icon name="close" size={14} />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {view.download === undefined ? null : (
        <DownloadNote
          note={view.download}
          text={text}
          show={() => void command({ _tag: "ShowDownload" })}
        />
      )}
      <button
        type="button"
        className="tabs__icon tabs__new"
        aria-label={text.newTab}
        data-action="tab-new"
        onClick={() => void command({ _tag: "New" })}
      >
        <Icon name="plus" />
      </button>
      <StripLabel text={words} room={view.bubbleRoom} />
      {microphone !== null ? (
        <Bubble
          title={text.microphone.title}
          closeLabel={text.bubble.close}
          room={view.bubbleRoom}
          place={{ left: microphone.left }}
          toggle="tab-microphone"
          name="microphone"
          onClose={closeMicrophone}
        >
          <p>
            {selected?.microphone === "allowed"
              ? text.microphone.allowed
              : selected?.microphone === "system"
                ? text.microphone.system
                : text.microphone.text}
          </p>
          {selected?.canForget ? (
            <button
              type="button"
              className="tabs__bubble-action"
              data-action="forget-microphone"
              onClick={() => {
                closeMicrophone();
                strip.current
                  ?.querySelector<HTMLElement>(`[data-tab="${selected.id}"] [role="tab"]`)
                  ?.focus();
                void command({
                  _tag: "ForgetMicrophone",
                  id: selected.id,
                  documentId: selected.documentId,
                });
              }}
            >
              {text.microphone.forget}
            </button>
          ) : null}
        </Bubble>
      ) : null}
    </div>
  );
}

// A slash marks a refusal.
function Microphone({ allowed }: { allowed: boolean }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d={
          allowed
            ? "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 11a7 7 0 0 0 14 0M12 18v4"
            : "M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-5.6-1.5M9 9v3a3 3 0 0 0 4.5 2.6M19 11a7 7 0 0 1-1.1 3.8M5 11a7 7 0 0 0 11.3 5.5M12 18v3M3 3l18 18"
        }
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}
