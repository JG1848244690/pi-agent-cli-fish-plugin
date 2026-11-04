/**
 * OpenCode TUI spike.
 *
 * Progress is deliberately stored in the same file as the Pi plugin
 * (`<agent dir>/fish/state.json`) through the shared state module, so reading a
 * book in Pi and then opening it in OpenCode lands on the same line. The state
 * module's lock + per-book merge keeps two running instances from rolling each
 * other back.
 *
 * The novel engine is also reused from the Pi package for now; both move to
 * `packages/core` once this interaction is validated.
 */

import { Plugin } from "@opencode/plugin/tui";

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

import { advanceFrom, anchorFor, backFrom, charsAt, percentOfPage, posFromChars } from "../../../src/paging.ts";
import { chapterAt, loadBook, pageAt, textWidth, type Book, type Pos } from "../../../src/reader.ts";
import { findMatches, indexFrom, MATCH_LIMIT, normalizeQuery, type Match } from "../../../src/search.ts";
import { loadState, saveState, watchState, type FishState } from "../../../src/state.ts";

/** Each mini line wraps at 66 columns, like the Pi version. */
const BODY_WIDTH = 66;
const GUTTER = "   ⎿  ";
const CONT = "      ";
const PROGRESS_SLOT = 6;
const GAP = 2;

/** Pi's agent directory, so both plugins resolve the same fish/state.json. */
function piAgentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!env) return join(homedir(), ".pi", "agent");
  if (env === "~") return homedir();
  if (env.startsWith("~/") || env.startsWith("~\\")) return join(homedir(), env.slice(2));
  return env;
}

export default Plugin.define({
  id: "fish.opencode",
  setup(context) {
    const agentDir = piAgentDir();
    let piState: FishState = loadState(agentDir);

    // UI-only state: the displayed position and whether the line is hidden.
    // Kept in memory so the slot re-renders on every page turn; the durable
    // progress itself lives in Pi's state file.
    const [view, updateView] = context.storage.memory("fish.view", {
      initial: { para: 0, chars: 0, hidden: false, miniLines: piState.config.miniLines },
    });

    // Loaded book content. Progress itself lives in `view` / Pi's state file.
    let book: Book | null = null;
    let unregisterSlot: (() => void) | null = null;
    /** Timestamp of the last entry this process wrote, to ignore our own watcher event. */
    let lastSavedAt = 0;
    /** Active search: hits in document order and the one we last jumped to. */
    let search: { query: string; matches: Match[]; index: number } | null = null;

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ message, variant });

    const currentPos = (): Pos | null => {
      if (!book) return null;
      const para = Math.max(0, Math.min(view.para, book.paragraphs.length - 1));
      return posFromChars(book, para, view.chars, BODY_WIDTH);
    };

    const percentOf = (pos: Pos): number => {
      if (!book) return 0;
      // Character based and end-aware, so this line and Pi's widget agree on the
      // same number at the same position (including 100% on the last page).
      const within = Math.min(book.paragraphs[pos.para]?.length ?? 0, view.chars);
      const chars = (book.prefixChars[pos.para] ?? 0) + within;
      return percentOfPage(book, pos, BODY_WIDTH, 1, chars);
    };

    /** Write the current line into Pi's state file (merge happens there). */
    const persist = (): void => {
      if (!book) return;
      const pos = currentPos();
      if (!pos) return;
      const chars = charsAt(book, pos, anchorFor(book, pos, BODY_WIDTH), BODY_WIDTH);
      const chapter = chapterAt(book, pos);
      const updatedAt = Date.now();
      piState.last = book.path;
      piState.books[book.path] = {
        para: pos.para,
        chars,
        percent: percentOf(pos),
        ...(chapter ? { chapter: chapter.number } : {}),
        updatedAt,
      };
      if (!piState.library.includes(book.path)) piState.library.push(book.path);
      saveState(agentDir, piState);
      lastSavedAt = updatedAt;
    };

    const setPos = (pos: Pos): void => {
      if (!book) return;
      const chars = charsAt(book, pos, anchorFor(book, pos, BODY_WIDTH), BODY_WIDTH);
      updateView((draft) => {
        draft.para = pos.para;
        draft.chars = chars;
      });
      persist();
    };

    const jumpToMatch = (match: Match): void => {
      if (!book) return;
      const para = Math.max(0, Math.min(match.para, book.paragraphs.length - 1));
      const pos = posFromChars(book, para, match.at, BODY_WIDTH);
      // Store the start of the line that holds the hit, not the hit itself:
      // Pi stores the same thing, so both surfaces print the same percentage.
      const chars = charsAt(book, pos, anchorFor(book, pos, BODY_WIDTH), BODY_WIDTH);
      updateView((draft) => {
        draft.para = pos.para;
        draft.chars = chars;
      });
      mount();
      persist();
    };

    const showMatch = (index: number): void => {
      if (!search || !book) return;
      const count = search.matches.length;
      const at = ((index % count) + count) % count;
      search.index = at;
      const match = search.matches[at];
      jumpToMatch(match);
      const chapter = chapterAt(book, { para: match.para, line: 0 });
      const meta = [`${at + 1}/${count}${count >= MATCH_LIMIT ? "+" : ""}`];
      if (chapter) meta.push(`ch.${chapter.number}`);
      toast(`“${search.query}” · ${meta.join(" · ")}`);
    };

    const find = (raw: string): void => {
      if (!book) {
        toast("fish: 先 /fish <文件路径> 打开一本书", "warning");
        return;
      }
      const query = normalizeQuery(raw);
      if (!query) {
        search = null;
        toast("fish: 已取消搜索", "info");
        return;
      }
      const matches = findMatches(book, query);
      if (!matches.length) {
        search = null;
        toast(`fish: 没有找到“${query}”`, "warning");
        return;
      }
      search = { query, matches, index: 0 };
      showMatch(indexFrom(matches, view.para, view.chars, 1));
    };

    const promptFind = async (): Promise<void> => {
      if (!book) {
        toast("fish: 先 /fish <文件路径> 打开一本书", "warning");
        return;
      }
      const answer = await context.ui.dialog.prompt({ title: "Fish: 搜索", placeholder: "关键词" });
      if (answer) find(answer);
    };

    const stepMatch = (direction: 1 | -1): void => {
      if (!search) {
        void promptFind();
        return;
      }
      showMatch(search.index + direction);
    };

    const open = (raw: string, resume?: { para: number; chars: number }): boolean => {
      // Refresh `last`/`books` so a book opened in Pi is picked up here too.
      piState = loadState(agentDir);
      const input = raw.trim() || piState.last || "";
      if (!input) {
        toast("fish: 用法 /fish <文件路径>", "warning");
        return false;
      }
      const file = isAbsolute(input) ? input : resolve(context.location?.directory ?? process.cwd(), input);
      let loaded: Book;
      try {
        loaded = loadBook(file);
      } catch (error) {
        toast(`fish: 打不开 ${file} — ${String(error)}`, "error");
        return false;
      }

      book = loaded;
      search = null;
      const saved = resume ?? piState.books[file];
      const para = Math.max(0, Math.min(saved?.para ?? 0, loaded.paragraphs.length - 1));
      const chars = Math.max(0, saved?.chars ?? 0);
      updateView((draft) => {
        draft.para = para;
        draft.chars = chars;
        draft.hidden = false;
        draft.miniLines = piState.config.miniLines;
      });
      mount();
      persist();
      toast(`fish: ${basename(file)}`, "success");
      return true;
    };

    const step = (direction: 1 | -1, quiet = false): void => {
      const pos = currentPos();
      if (!book || !pos) {
        // Bound to alt+j / alt+k globally, so staying silent matters: a warning
        // toast on every keypress while no book is open would be noise.
        if (!quiet) toast("fish: 先 /fish <文件路径> 打开一本书", "warning");
        return;
      }
      if (direction > 0) {
        const next = advanceFrom(book, pos, null, BODY_WIDTH, 1, 1);
        if (!next.moved) {
          toast("fish: 已经读到结尾了", "info");
          return;
        }
        setPos(next.pos);
      } else {
        setPos(backFrom(book, pos, null, BODY_WIDTH, 1, 1).pos);
      }
    };

    const save = (): void => {
      if (!book) {
        toast("fish: 没有打开的书", "warning");
        return;
      }
      const pos = currentPos();
      persist();
      toast(`fish: 已保存 ${pos ? percentOf(pos) : 0}% · ${basename(book.path)}`, "success");
    };

    /** Move by one mini page: however many lines the widget currently shows. */
    const stepPage = (direction: 1 | -1): void => {
      const pos = currentPos();
      if (!book || !pos) {
        toast("fish: 先 /fish <文件路径> 打开一本书", "warning");
        return;
      }
      const lines = Math.max(1, Math.min(10, view.miniLines));
      if (direction > 0) {
        const next = advanceFrom(book, pos, null, BODY_WIDTH, 1, lines);
        if (!next.moved) {
          toast("fish: 已经读到结尾了", "info");
          return;
        }
        setPos(next.pos);
      } else {
        setPos(backFrom(book, pos, null, BODY_WIDTH, 1, lines).pos);
      }
    };

    const close = (): void => {
      if (book) persist();
      book = null;
      search = null;
      unmount();
      toast("fish: 已合上", "info");
    };

    const hide = (): void => {
      if (!book) return;
      updateView((draft) => {
        draft.hidden = true;
      });
      unmount();
    };

    const show = (): void => {
      if (!book) return;
      updateView((draft) => {
        draft.hidden = false;
      });
      mount();
    };

    const toggle = (): void => {
      if (!book) return;
      if (view.hidden) show();
      else hide();
    };

    const mount = (): void => {
      if (unregisterSlot) return;
      unregisterSlot = context.ui.slot({
        append: "session.composer.top",
        render: () => {
          if (!book || view.hidden) return null;
          const pos = currentPos();
          const count = Math.max(1, Math.min(10, view.miniLines));
          const page = pos ? pageAt(book, pos, BODY_WIDTH, count) : undefined;
          const first = page?.lines[0];
          if (!pos || !first) return null;
          const percent = percentOf(pos);
          // `line.text.length` counts UTF-16 units, but the terminal pads by
          // display columns: a Chinese character is two. Measuring in columns is
          // what keeps the percentage at the right edge of each 66-column line.
          const pad = Math.max(GAP, BODY_WIDTH + GUTTER.length - textWidth(first.text) - PROGRESS_SLOT);
          const firstLine = `${GUTTER}${first.text}${" ".repeat(pad)}${`${percent}%`.padStart(PROGRESS_SLOT)}`;
          if (page.lines.length === 1) return <text fg={context.theme.text.muted}>{firstLine}</text>;
          return (
            <box flexDirection="column">
              {page.lines.map((line, index) => (
                <text fg={context.theme.text.muted}>{index === 0 ? firstLine : `${CONT}${line.text}`}</text>
              ))}
            </box>
          );
        },
      });
    };

    const unmount = (): void => {
      unregisterSlot?.();
      unregisterSlot = null;
    };

    // Resume the last book on TUI start when Pi's resume setting allows it.
    if (piState.config.resumeOnStart && piState.last && existsSync(piState.last)) {
      open(piState.last);
    }

    // Live sync with Pi (and other OpenCode windows) through the shared file.
    // Adopting a position never writes back, so the two processes do not echo.
    const stopWatching = watchState(agentDir, (disk) => {
      piState = disk;
      if (disk.config.miniLines !== view.miniLines) {
        updateView((draft) => {
          draft.miniLines = disk.config.miniLines;
        });
      }
      const current = book;
      if (!current) return;
      const entry = disk.books[current.path];
      if (!entry) return;
      if (entry.para === view.para && (entry.chars ?? 0) === view.chars) {
        lastSavedAt = Math.max(lastSavedAt, entry.updatedAt);
        return;
      }
      if (entry.updatedAt < lastSavedAt) return;
      const para = Math.max(0, Math.min(entry.para, current.paragraphs.length - 1));
      updateView((draft) => {
        draft.para = para;
        draft.chars = Math.max(0, entry.chars ?? 0);
      });
      lastSavedAt = entry.updatedAt;
    });

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "fish.next",
          title: "Fish: next line",
          bind: "alt+j",
          slash: { name: "fish-next" },
          run: () => step(1, true),
        },
        {
          id: "fish.prev",
          title: "Fish: previous line",
          bind: "alt+k",
          slash: { name: "fish-prev" },
          run: () => step(-1, true),
        },
        {
          id: "fish.page.next",
          title: "Fish: next mini page",
          bind: "alt+shift+j",
          slash: { name: "fish-page-next" },
          run: () => stepPage(1),
        },
        {
          id: "fish.page.prev",
          title: "Fish: previous mini page",
          bind: "alt+shift+k",
          slash: { name: "fish-page-prev" },
          run: () => stepPage(-1),
        },
        {
          id: "fish.toggle",
          title: "Fish: show/hide",
          bind: "alt+m",
          slash: { name: "fish-toggle" },
          run: () => toggle(),
        },
        {
          id: "fish.toggle.h",
          title: "Fish: show/hide",
          bind: "alt+h",
          run: () => toggle(),
        },
        {
          id: "fish.hide",
          title: "Fish: hide the line",
          slash: { name: "fish-hide" },
          run: () => hide(),
        },
        {
          id: "fish.show",
          title: "Fish: show the line",
          slash: { name: "fish-show" },
          run: () => show(),
        },
        {
          id: "fish.mini.lines",
          title: "Fish: set mini lines",
          slash: { name: "fish-mini-lines", arguments: true },
          run: (input) => {
            const lines = Number.parseInt((input ?? "").trim(), 10);
            if (!Number.isFinite(lines) || lines < 1 || lines > 10) {
              toast("fish: 用法 /fish-mini-lines <1-10>", "warning");
              return;
            }
            piState.config.miniLines = lines;
            saveState(agentDir, piState);
            updateView((draft) => {
              draft.miniLines = lines;
            });
            toast(`fish: mini ${lines} 行`, "success");
          },
        },
        {
          id: "fish.open",
          title: "Fish: open a book",
          slash: { name: "fish", aliases: ["fish-open"], arguments: true },
          run: (input) => {
            open(input ?? "");
          },
        },
        {
          id: "fish.find",
          title: "Fish: search the book",
          slash: { name: "fish-find", arguments: true },
          run: (input) => {
            const raw = (input ?? "").trim();
            if (raw.toLowerCase() === "off") {
              search = null;
              toast("fish: 已取消搜索", "info");
              return;
            }
            if (raw) {
              find(raw);
              return;
            }
            void promptFind();
          },
        },
        {
          id: "fish.find.next",
          title: "Fish: next match",
          bind: "alt+n",
          slash: { name: "fish-find-next" },
          run: () => stepMatch(1),
        },
        {
          id: "fish.find.prev",
          title: "Fish: previous match",
          slash: { name: "fish-find-prev" },
          run: () => stepMatch(-1),
        },
        {
          id: "fish.save",
          title: "Fish: save progress",
          slash: { name: "fish-save" },
          run: () => save(),
        },
        {
          id: "fish.close",
          title: "Fish: close the book",
          slash: { name: "fish-close" },
          run: () => close(),
        },
      ],
      bindings: ["fish.next", "fish.prev", "fish.page.next", "fish.page.prev", "fish.toggle", "fish.toggle.h", "fish.find.next"],
    }));

    return () => {
      stopWatching();
      unmount();
    };
  },
});
