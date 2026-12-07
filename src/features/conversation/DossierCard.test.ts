// The dossier card's band (Soft / Instrument layouts, shared by the sub-agent and the workflow
// cards) is a button for the keyboard too: it is in the tab order, Enter and Space press it (once,
// not on auto-repeat), a key typed in something inside the card does not, and an in-place
// expander says whether it is expanded. Same createElement + react-dom/client harness as the
// other thread tests.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DossierCard, isActivationKey, type DossierState } from "./DossierCard";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function mount(props: Partial<Parameters<typeof DossierCard>[0]> & { onActivate: () => void }) {
  act(() => {
    root.render(
      createElement(
        DossierCard,
        {
          kind: "agent",
          icon: "spark",
          label: "Sub-agent",
          state: "done" as DossierState,
          title: "Explore the repo",
          chev: "chev",
          ...props,
        },
        createElement("button", { className: "inner" }, "inside"),
      ),
    );
  });
}

const band = () => container.querySelector<HTMLElement>(".cv-dossier-band")!;

function press(el: HTMLElement, key: string, repeat = false) {
  const e = new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
  act(() => {
    el.dispatchEvent(e);
  });
  return e;
}

describe("DossierCard band", () => {
  it("is a focusable button", () => {
    mount({ onActivate: () => {} });
    expect(band().getAttribute("role")).toBe("button");
    expect(band().tabIndex).toBe(0);
  });

  it("Enter and Space press it, and keep their default (no scroll) from happening", () => {
    const onActivate = vi.fn();
    mount({ onActivate });
    expect(press(band(), "Enter").defaultPrevented).toBe(true);
    expect(press(band(), " ").defaultPrevented).toBe(true);
    expect(onActivate).toHaveBeenCalledTimes(2);
  });

  it("other keys, auto-repeat and keys typed inside the card do not", () => {
    const onActivate = vi.fn();
    mount({ onActivate });
    press(band(), "a");
    press(band(), "Enter", true);
    press(container.querySelector<HTMLElement>(".inner")!, "Enter");
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("a click presses it", () => {
    const onActivate = vi.fn();
    mount({ onActivate });
    act(() => band().click());
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it("an in-place expander says whether it is expanded; an opener says it opens a dialog", () => {
    mount({ onActivate: () => {}, open: true, expanded: true });
    expect(band().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector<HTMLElement>(".cv-dossier")?.dataset.open).toBe("");
    mount({ onActivate: () => {}, open: false, expanded: false });
    expect(band().getAttribute("aria-expanded")).toBe("false");
    mount({ onActivate: () => {}, kind: "workflow", chev: "arrow", hasPopup: "dialog" });
    expect(band().hasAttribute("aria-expanded")).toBe(false);
    expect(band().getAttribute("aria-haspopup")).toBe("dialog");
  });

  it("one state cascade for both cards", () => {
    const text = (state: DossierState, doneLabel?: string) => {
      mount({ onActivate: () => {}, state, doneLabel });
      return container.querySelector(".cv-dossier-state")?.textContent;
    };
    expect(text("err")).toBe("Failed");
    expect(text("stop")).toBe("Stopped");
    expect(text("done")).toBe("Done");
    expect(text("done", "1m 4s")).toBe("1m 4s");
    expect(container.querySelector<HTMLElement>(".cv-dossier")?.dataset.state).toBe("done");
  });
});

describe("isActivationKey", () => {
  it("Enter and Space, never on repeat", () => {
    expect(isActivationKey({ key: "Enter", repeat: false })).toBe(true);
    expect(isActivationKey({ key: " ", repeat: false })).toBe(true);
    expect(isActivationKey({ key: "Enter", repeat: true })).toBe(false);
    expect(isActivationKey({ key: "Escape", repeat: false })).toBe(false);
  });
});
