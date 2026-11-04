import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { anchorFor, posFromChars, reanchor } from "../src/paging.ts";
import { loadBook, wrapParagraph, type Book, type Pos } from "../src/reader.ts";
import { FishReaderView, type ReaderActions, type ReaderResult } from "../src/reader-view.ts";

/** The long paragraph sits first, so a wrapped-line index means text per width. */
function makeBook(): Book {
  const dir = mkdtempSync(join(tmpdir(), "pi-fish-reader-"));
  const file = join(dir, "book.txt");
  const body = "陈平安蹲在泥瓶巷的墙根下，看着檐下那串风铃发呆。".repeat(40);
  writeFileSync(file, [body, "第二章 泥瓶巷", "短段落。"].join("\n"), "utf8");
  return loadBook(file);
}

const theme = { fg: (_token: string, text: string) => text };
const host = { requestRender() {} };

type Mouse = Parameters<FishReaderView["handleMouse"]>[0];

function mouse(partial: Partial<Mouse>): Mouse {
  return { type: "click", button: "left", x: 0, y: 0, screenX: 0, screenY: 0, ...partial } as Mouse;
}

interface Harness {
  book: Book;
  state: { book: Book; pos: Pos; fakeName: string; readerLines: number; autoSeconds: number; percent?: () => number };
  view: FishReaderView;
  done: ReaderResult[];
  syncedWidths: number[];
  calls: string[];
}

/**
 * Mirrors how index.ts wires the reader: `sync` re-anchors the session position
 * with the same helper the widget uses, so the test exercises the real
 * widget-width -> reader-width transition.
 */
function harness(width = 66): Harness {
  const book = makeBook();
  const state = { book, pos: { para: 0, line: 3 } as Pos, fakeName: "session.ts", readerLines: 15, autoSeconds: 0 };
  const done: ReaderResult[] = [];
  const syncedWidths: number[] = [];
  const calls: string[] = [];
  let anchor = anchorFor(book, state.pos, width);

  let view!: FishReaderView;
  const actions = {
    next: () => calls.push("next"),
    prev: () => calls.push("prev"),
    nextChapter: () => calls.push("chapter+"),
    prevChapter: () => calls.push("chapter-"),
    toggleAuto: () => calls.push("auto"),
    find: () => calls.push("find"),
    nextMatch: () => calls.push("match+"),
    prevMatch: () => calls.push("match-"),
    quit: () => view.close("quit"),
    boss: () => view.close("boss"),
    sync(next: number) {
      syncedWidths.push(next);
      if (anchor.width === next) return;
      state.pos = reanchor(book, state.pos, anchor, next);
      anchor = anchorFor(book, state.pos, next);
    },
  } satisfies ReaderActions;

  view = new FishReaderView(state, theme, host, (result) => done.push(result), actions);
  return { book, state, view, done, syncedWidths, calls };
}

test("re-anchors the widget's line index when the reader opens at a new width", () => {
  const h = harness(66);
  const paragraph = h.book.paragraphs[0];

  // Line 3 of the 66-column widget is character 99 of the paragraph.
  assert.equal(anchorFor(h.book, h.state.pos, 66).chars, 99);

  // A 100-column terminal makes the reader body 94 columns, where line 3 holds
  // a completely different sentence.
  const lines = h.view.render(100);
  const expected = posFromChars(h.book, 0, 99, 94);

  assert.deepEqual(h.syncedWidths, [94], "sync runs once, with the body width");
  assert.deepEqual(h.state.pos, expected, "position moved to the line that holds the same characters");
  assert.notEqual(h.state.pos.line, 3, "the stale widget index is not reused");
  assert.equal(lines[1].slice(6), wrapParagraph(paragraph, 94)[expected.line], "first body line matches the re-anchored position");
});

test("a raw line index does not survive the width change (the bug this hook fixes)", () => {
  const book = makeBook();
  const at94 = wrapParagraph(book.paragraphs[0], 94);
  assert.notEqual(at94[3], at94[posFromChars(book, 0, 99, 94).line], "line 3 means different text at a different width");
});

test("does not re-anchor twice for the same width", () => {
  const h = harness(66);
  h.view.render(100);
  h.view.render(100);
  h.view.invalidate();
  h.view.render(100);
  assert.deepEqual(h.syncedWidths, [94]);
});

test("re-anchors again after a terminal resize", () => {
  const h = harness(66);
  h.view.render(100);
  h.view.render(140);
  assert.deepEqual(h.syncedWidths, [94, 134]);
  assert.deepEqual(h.state.pos, posFromChars(h.book, 0, 99, 134));
});

test("renders the header, the body and the meta line", () => {
  const h = harness(66);
  const lines = h.view.render(100);
  assert.match(lines[0], /Read\(session\.ts\)/);
  assert.equal(lines.length, 1 + h.state.readerLines + 2, "header + body + meta + key hint");
  assert.match(lines[lines.length - 2], /^\s+… \d{1,3}%/);
});

test("uses the session percentage provider when one is supplied", () => {
  const h = harness(66);
  let asked = 0;
  h.state.percent = () => {
    asked++;
    return 42;
  };
  const lines = h.view.render(100);
  assert.equal(asked, 1);
  assert.match(lines[lines.length - 2], /42%/);
});

test("handleInput maps the reader keys", () => {
  const h = harness(66);
  h.view.handleInput("j");
  h.view.handleInput("k");
  h.view.handleInput("]");
  h.view.handleInput("[");
  h.view.handleInput("/");
  h.view.handleInput("n");
  h.view.handleInput("N");
  h.view.handleInput("a");
  assert.deepEqual(h.calls, ["next", "prev", "chapter+", "chapter-", "find", "match+", "match-", "auto"]);
});

test("quit and boss each close the view once", () => {
  const quitter = harness(66);
  quitter.view.handleInput("q");
  quitter.view.handleInput("b");
  assert.deepEqual(quitter.done, ["quit"], "a closed view ignores further keys");

  const bosser = harness(66);
  bosser.view.handleInput("b");
  bosser.view.handleInput("q");
  assert.deepEqual(bosser.done, ["boss"]);
});

test("a left click pages forward and a right click pages back", () => {
  const h = harness(66);
  assert.deepEqual(h.view.handleMouse(mouse({ type: "press", button: "left" })), { handled: true });
  h.view.handleMouse(mouse({ button: "left" }));
  h.view.handleMouse(mouse({ button: "right" }));
  assert.deepEqual(h.calls, ["next", "prev"]);
});
