/**
 * Preview the always-on widget rendering without starting Pi.
 *
 *   node test/preview.ts "..\小说.txt" [width]
 *
 * The body is wrapped at `widgetBodyWidth(width)` — the same call the widget
 * makes — so what you see here is what Pi puts above the editor.
 */

import { basename } from "node:path";
import { advanceFrom, backFrom } from "../src/paging.ts";
import { loadBook } from "../src/reader.ts";
import { FishWidget, widgetBodyWidth } from "../src/widget.ts";

const file = process.argv[2];
if (!file) {
  console.error("usage: node test/preview.ts <novel.txt|novel.epub> [width]");
  process.exit(1);
}

const width = Number.parseInt(process.argv[3] ?? "80", 10);
const book = loadBook(file);
const state = { book, pos: { para: 0, line: 0 }, fakeName: "session.ts" };
const theme = { fg: (_token: string, text: string) => text };
const widget = new FishWidget(state, theme, { requestRender() {} });

const show = (label: string): void => {
  widget.invalidate();
  if (label) console.log(`--- ${label} ---`);
  for (const line of widget.render(width)) console.log(line);
  console.log("");
};

console.log(
  `# ${basename(book.path)}  encoding=${book.encoding}  paragraphs=${book.paragraphs.length}  chapters=${book.chapterParas.length}`,
);
console.log(`# width=${width}  body=${widgetBodyWidth(width)}`);
console.log("");

const body = widgetBodyWidth(width);
state.pos = advanceFrom(book, state.pos, null, body, 1, 1).pos;
show("");
state.pos = advanceFrom(book, state.pos, null, body, 1, 1).pos;
show("next");
state.pos = backFrom(book, state.pos, null, body, 1, 1).pos;
show("prev");
widget.invalidate();
console.log(`# tip: /fish opens the many-line reader; this preview is the one line only.`);
