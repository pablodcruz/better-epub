import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProgressScrubber } from "./App";

let root: Root;
let slider: HTMLInputElement;
const seek = vi.fn();
const render = (progress: number) => act(() => root.render(<ProgressScrubber progress={progress} onSeek={seek} />));
const key = (type: "keydown" | "keyup", key: string) => act(() => {
  slider.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true }));
});
const pointer = (type: string) => act(() => {
  slider.dispatchEvent(new PointerEvent(type, { bubbles: true }));
});

// jsdom doesn't apply range defaults. Simulate the native value change and input event.
function input(value: number) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, String(value));
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function expectProgress(value: number) {
  const percent = `${Math.round(value * 100)}%`;
  expect(slider.valueAsNumber).toBe(value);
  expect(slider).toHaveAttribute("aria-valuetext", `${percent} complete`);
  expect(document.querySelector("output")?.textContent).toBe(percent);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  seek.mockClear();
  render(0.5);
  slider = document.querySelector("input")!;
  slider.focus();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it.each([
  ["ArrowUp", 0.62, 0.61], ["ArrowDown", 0.38, 0.37],
  ["ArrowRight", 0.62, 0.61], ["ArrowLeft", 0.38, 0.37],
  ["Home", 0, 0], ["End", 1, 0.99], ["PageUp", 0.6, 0.58], ["PageDown", 0.4, 0.39],
] as const)("previews %s until release, then follows the reported page", (name, target, page) => {
  key("keydown", name);
  input(target);
  key("keyup", "Shift");
  expectProgress(target);
  expect(seek).not.toHaveBeenCalled();
  key("keyup", name);
  expect(seek).toHaveBeenCalledExactlyOnceWith(target);
  expectProgress(0.5);
  render(page);
  expectProgress(page);
  key("keydown", name);
  expectProgress(page);
});

it("continues small key steps across the same page until focus leaves the slider", () => {
  render(0);
  key("keydown", "ArrowRight");
  input(0.12);
  key("keyup", "ArrowRight");
  expectProgress(0);
  key("keydown", "ArrowRight");
  expect(slider.valueAsNumber).toBe(0.12);
  input(0.121);
  key("keyup", "ArrowRight");
  expect(seek.mock.calls).toEqual([[0.12], [0.121]]);
  expectProgress(0);
  act(() => slider.blur());
  slider.focus();
  key("keydown", "ArrowRight");
  expectProgress(0);
});

it.each(["pointerup", "blur"])("commits a drag once on %s even if the page stays the same", (release) => {
  pointer("pointerdown");
  input(0.52);
  expectProgress(0.52);
  expect(seek).not.toHaveBeenCalled();
  if (release === "pointerup") pointer("pointerup");
  act(() => slider.blur());
  expect(seek).toHaveBeenCalledExactlyOnceWith(0.52);
  expectProgress(0.5);
});
