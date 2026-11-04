import assert from "node:assert/strict";
import { test } from "node:test";

import type { ShelfEntry } from "../src/library.ts";
import { FishPaletteView, type PaletteResult, type PaletteState } from "../src/search-view.ts";

const theme = { fg: (_token: string, text: string) => text, bold: (text: string) => text };
const host = { requestRender() {} };

/** Results start 4 rows down: rule, title, input, gap. */
const RESULTS_TOP = 4;

type Mouse = Parameters<FishPaletteView["handleMouse"]>[0];

function mouse(partial: Partial<Mouse>): Mouse {
  return { type: "click", button: "left", x: 0, y: 0, screenX: 0, screenY: 0, ...partial } as Mouse;
}

function shelf(count: number): ShelfEntry[] {
  return Array.from({ length: count }, (_value, index) => ({
    path: `D:/books/book-${index + 1}.txt`,
    title: `book-${index + 1}.txt`,
    percent: index * 5,
    chapter: 0,
    reading: false,
    updatedAt: count - index,
  }));
}

function palette(entries: ShelfEntry[]) {
  const state: PaletteState = { mode: "shelf", book: null, query: "", from: { para: 0, at: 0 }, shelf: entries };
  const results: PaletteResult[] = [];
  const view = new FishPaletteView(state, theme, host, (result) => results.push(result));
  return { state, view, results };
}

/** The five result rows, top to bottom. */
function rows(view: FishPaletteView): string[] {
  return view.render(80).slice(RESULTS_TOP, RESULTS_TOP + 5);
}

test("the shelf shows five rows", () => {
  const { view } = palette(shelf(3));
  const lines = rows(view);
  assert.equal(lines.length, 5);
  assert.match(lines[0], /book-1\.txt/);
  assert.match(lines[2], /book-3\.txt/);
  assert.equal(lines[3].trim(), "", "no empty-state filler once there are books");
});

test("a sixth book is reachable by scrolling the shelf window", () => {
  const { view } = palette(shelf(8));
  assert.match(rows(view)[4], /book-5\.txt/, "first window ends at the fifth book");

  // Six presses of "down" walk the selection to book-8.
  for (let i = 0; i < 6; i++) view.handleInput("\u001b[B");
  const lines = rows(view);
  assert.match(lines[4], /book-8\.txt/, "the window followed the selection");
  assert.match(lines[0], /book-4\.txt/);
  assert.ok(!lines.some((line) => /book-1\.txt/.test(line)), "book-1 scrolled out of view");
});

test("selection wraps around the whole shelf, not just the visible five", () => {
  const { view, results } = palette(shelf(7));
  // Seven downs from book-1 land back on book-1; a sixth would be book-7.
  for (let i = 0; i < 6; i++) view.handleInput("\u001b[B");
  view.handleInput("\r");
  assert.deepEqual(results.at(-1), { kind: "open", path: "D:/books/book-7.txt" });
});

test("clicking a scrolled row opens the book under the cursor", () => {
  const { view, results } = palette(shelf(8));
  for (let i = 0; i < 6; i++) view.handleInput("\u001b[B"); // selected = book-7, window starts at book-4
  view.handleMouse(mouse({ type: "click", y: RESULTS_TOP + 4 })); // last visible row = book-8
  assert.deepEqual(results.at(-1), { kind: "open", path: "D:/books/book-8.txt" });
});

test("a click outside the result rows is ignored", () => {
  const { view, results } = palette(shelf(8));
  view.handleMouse(mouse({ type: "click", y: RESULTS_TOP + 5 }));
  assert.deepEqual(results, []);
});

test("typing filters the shelf and resets the window to the top", () => {
  const { view } = palette(shelf(8));
  for (let i = 0; i < 6; i++) view.handleInput("\u001b[B");
  for (const ch of "book-2") view.handleInput(ch);
  const lines = rows(view);
  assert.match(lines[0], /book-2\.txt/);
  assert.equal(lines[1].trim(), "", "only one book matches");
});
