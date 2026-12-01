import {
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
import { localeOf, messages, type TabsText } from "./messages.ts";
import { clampedOffset, dropIndex, reordered, stepAside, type Slot } from "./tabDrag.ts";

// The strip of the main window's tabs (?view=tabs; #82, variant A, after the window's prototype
// #/lab/okno-gen4): Back, Forward and Reload of the tab in front, the tabs, and a new tab. The
// main process names each tab from its address, never its page's title. Only a drag moves a tab
// (people switch tabs all day): the others make room, and the dropped tab comes to the front.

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

interface Drag {
  readonly id: number;
  readonly pointerId: number;
  readonly startX: number;
  readonly from: number;
  readonly elements: ReadonlyArray<HTMLElement>;
  readonly slots: ReadonlyArray<Slot>;
  readonly step: number;
  started: boolean;
  to: number;
}

export function TabStrip() {
  const [view, setView] = useState<TabsView | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  // The click that ends a drag does not also act on the tab's button.
  const swallowClick = useRef(false);
  useEffect(() => {
    const stop = window.lazurio.tabs.subscribe(setView);
    void window.lazurio.tabs.getState().then(setView);
    return stop;
  }, []);
  // The tab in front stays in view, however many tabs there are and however narrow the window.
  useEffect(() => {
    const element = strip.current;
    if (element === null) return;
    const reveal = () =>
      element
        .querySelector<HTMLElement>(`[data-tab="${view?.active ?? 0}"]`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(element);
    return () => observer.disconnect();
  }, [view]);
  const text = messages[localeOf(navigator.language)].tabs;
  const command = window.lazurio.tabs.command;
  if (view === null) return <div className="tabs" />;
  // Each tab back in its place, the strip as before the drag.
  const endDrag = () => {
    const current = drag.current;
    drag.current = null;
    if (current === null) return;
    for (const element of current.elements) {
      element.style.transform = "";
      element.classList.remove("is-dragged");
    }
    if (strip.current !== null) delete strip.current.dataset["dragging"];
  };
  const startDrag = (id: number) => (event: ReactPointerEvent<HTMLElement>) => {
    swallowClick.current = false;
    if (event.button !== 0 || drag.current !== null || strip.current === null) return;
    if (event.target instanceof Element && event.target.closest(".tabs__close") !== null) return;
    const elements = [...strip.current.querySelectorAll<HTMLElement>("[data-tab]")];
    const from = elements.findIndex((element) => element.dataset["tab"] === String(id));
    if (from === -1) return;
    const slots = elements.map((element) => {
      const { left, width } = element.getBoundingClientRect();
      return { left, width };
    });
    const gap = Number.parseFloat(getComputedStyle(strip.current).columnGap) || 0;
    drag.current = {
      id,
      pointerId: event.pointerId,
      startX: event.clientX,
      from,
      elements,
      slots,
      step: (slots[from]?.width ?? 0) + gap,
      started: false,
      to: from,
    };
  };
  const moveDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    const raw = event.clientX - current.startX;
    if (!current.started) {
      if (Math.abs(raw) < DRAG_THRESHOLD || current.slots.length < 2) return;
      current.started = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      current.elements[current.from]?.classList.add("is-dragged");
      if (strip.current !== null) strip.current.dataset["dragging"] = "";
    }
    const offset = clampedOffset(current.slots, current.from, raw);
    current.to = dropIndex(current.slots, current.from, offset);
    current.elements.forEach((element, index) => {
      const x =
        index === current.from ? offset : stepAside(index, current.from, current.to, current.step);
      element.style.transform = x === 0 ? "" : `translateX(${x}px)`;
    });
  };
  const dropDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    if (!current.started) {
      drag.current = null;
      return;
    }
    swallowClick.current = true;
    const { id, from, to } = current;
    // The new order shows at once, in the same frame the tabs leave their offsets, before the
    // main process confirms it.
    if (to !== from) setView({ ...view, tabs: reordered(view.tabs, from, to) });
    endDrag();
    if (to !== from) void command({ _tag: "Move", id, to });
    void command({ _tag: "Activate", id });
  };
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
              onPointerMove={moveDrag}
              onPointerUp={dropDrag}
              onPointerCancel={endDrag}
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
    </div>
  );
}
