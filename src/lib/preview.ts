// Obsidian-style live preview for the markdown editor.
// The document is always the raw markdown source; decorations hide the syntax and
// render compiled output everywhere except on the cursor's line while focused.
// The reveal rule, in full:
// - ONE line reveals: the line holding the selection head (a range selection
//   does not reveal everything it covers — select-all would flip the whole doc
//   to raw). A table or $$ block containing that line reveals as a whole.
// - Line styling (heading size, quote rule, list class) stays on the revealed
//   line; only the syntax characters appear, so moving the cursor never changes
//   line heights by itself.
// - While a mouse button is down the reveal is FROZEN: CodeMirror maps every
//   mousemove against the layout, so a reflow under the pointer turned click
//   jitter into a jumped caret or a micro-selection. It thaws after mouseup.
//   Exception: a press on a rendered formula pins the reveal to the formula's
//   line at once and anchors the drag at its start/end (mathPress) — selecting
//   math means raw text. Never let the reveal follow a drag: it feeds back.
// Hidden ranges are NOT atomic (only the checkbox is): the cursor traverses raw
// offsets. ↑/↓ are CodeMirror's native visual-line motion (wrapped lines step
// row by row, the pixel column is kept), plus one guard: native motion leaps
// over block widgets, so a move that would cross a rendered table/$$ block stops
// on its edge line instead, which reveals it raw.
// Widgets carry no document positions — clicks ask the view (posAtDOM), so an
// edit above a widget never forces it to rebuild. Styles for these JS-created
// DOM elements live in global.css (Astro scoping wouldn't match them).
import { marked } from 'marked';
import {
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  RangeSet,
  type Extension,
} from '@codemirror/state';
import {
  EditorView,
  Decoration,
  ViewPlugin,
  keymap,
  type DecorationSet,
  WidgetType,
} from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { renderToString as renderKatex } from 'katex';
import 'katex/dist/katex.min.css';

// ---------- focus + pointer state ----------
const setFocus = StateEffect.define<boolean>();
const focusField = StateField.define<boolean>({
  create: () => false,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setFocus)) v = e.value;
    return v;
  },
});

// a press pins the reveal to one line number (0 = none) until release; null = free
const setPointer = StateEffect.define<number | null>();
const pointerField = StateField.define<number | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setPointer)) v = e.value;
    return v;
  },
});

// anything that can end a press; the release runs a tick later so CodeMirror's
// own mouseup (a document listener) settles the selection on the frozen layout
const RELEASE = ['mouseup', 'dragend', 'drop', 'blur'] as const;

const pointerWatch = ViewPlugin.fromClass(
  class {
    release: () => void;
    dead = false;
    constructor(readonly view: EditorView) {
      this.release = () =>
        setTimeout(() => {
          if (!this.dead && view.state.field(pointerField) !== null) {
            view.dispatch({ effects: setPointer.of(null) });
          }
        });
      for (const ev of RELEASE) window.addEventListener(ev, this.release);
    }
    destroy(): void {
      this.dead = true;
      for (const ev of RELEASE) window.removeEventListener(ev, this.release);
    }
  },
  {
    eventHandlers: {
      mousedown(e) {
        // pin what is revealed now; a press on a formula re-pins to its line (mathPress)
        if (e.button === 0) this.view.dispatch({ effects: setPointer.of(revealOf(this.view.state)) });
      },
      keydown() {
        this.release(); // a lost mouseup must never leave the reveal frozen
      },
    },
  },
);

// ---------- widgets ----------
type DecoRange = { from: number; to: number; value: Decoration };

const MATH_SEL = '.cm-math-inline, .cm-math-block';

// a click on a rendered widget puts the caret at `pos` (which reveals the raw
// source there) instead of letting the browser place it. touchOnly: a real
// mouse press is left to CodeMirror (mathPress), only a tap's synthetic
// mousedown — which CodeMirror ignores — is handled here.
function caretOnClick(
  el: HTMLElement,
  view: EditorView,
  pos: (e: MouseEvent) => number,
  touchOnly = false,
): void {
  let touchAt = 0;
  if (touchOnly) el.addEventListener('touchstart', () => (touchAt = Date.now()), { passive: true });
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (touchOnly && Date.now() - touchAt > 2000) return;
    e.preventDefault();
    const at = pos(e);
    view.dispatch({
      selection: { anchor: at },
      effects: EditorView.scrollIntoView(at, { y: 'nearest' }),
    });
    view.focus();
  });
}

class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const s = document.createElement('span');
    s.className = 'cm-li-bullet';
    s.textContent = '•';
    return s;
  }
  eq(): boolean {
    return true;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

class HrWidget extends WidgetType {
  eq(): boolean {
    return true;
  }
  toDOM(view: EditorView): HTMLElement {
    const d = document.createElement('div');
    d.className = 'cm-hr-widget';
    caretOnClick(d, view, () => view.posAtDOM(d));
    return d;
  }
  ignoreEvent(): boolean {
    return true; // the click reveals the raw rule, cursor at its line start
  }
}

class ImgWidget extends WidgetType {
  constructor(
    readonly alt: string,
    readonly src: string,
  ) {
    super();
  }
  eq(o: ImgWidget): boolean {
    return o.src === this.src && o.alt === this.alt;
  }
  toDOM(view: EditorView): HTMLElement {
    const img = document.createElement('img');
    img.className = 'cm-img-widget';
    img.src = this.src;
    img.alt = this.alt;
    img.title = this.alt || this.src;
    img.loading = 'lazy';
    caretOnClick(img, view, () => view.posAtDOM(img));
    return img;
  }
  ignoreEvent(): boolean {
    return true; // the click reveals the raw image syntax at its start
  }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(o: CheckboxWidget): boolean {
    return o.checked === this.checked;
  }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.addEventListener('click', (e) => {
      e.preventDefault();
      const at = view.posAtDOM(box) + 1; // the char inside [ ]
      view.dispatch({
        changes: { from: at, to: at + 1, insert: box.checked ? ' ' : 'x' },
      });
    });
    return box;
  }
  ignoreEvent(): boolean {
    return true; // the checkbox handles its own clicks
  }
}

// offsets (relative to `base`) of each cell's text start in a raw table line
// (split on unescaped pipes; a leading/trailing pipe opens/closes the row, not a cell)
function cellOffsets(text: string, base: number): number[] {
  const pieces: { s: number; e: number }[] = [];
  let s = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '|' && text[i - 1] !== '\\') {
      pieces.push({ s, e: i });
      s = i + 1;
    }
  }
  pieces.push({ s, e: text.length });
  const trimmed = text.trim();
  const lo = trimmed.startsWith('|') ? 1 : 0;
  const hi = pieces.length - (trimmed.endsWith('|') ? 1 : 0);
  const out: number[] = [];
  for (let k = lo; k < hi; k++) {
    let t = pieces[k].s;
    while (t < pieces[k].e && /\s/.test(text[t])) t++;
    out.push(base + t);
  }
  return out;
}

class TableWidget extends WidgetType {
  constructor(
    readonly raw: string, // the block's source — equal source, equal offsets
    readonly html: string,
    readonly rows: number[][], // cell offsets from the block start, header row first
  ) {
    super();
  }
  eq(o: TableWidget): boolean {
    return o.raw === this.raw;
  }
  ignoreEvent(): boolean {
    return true; // clicks map to the clicked cell's source position
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-table';
    wrap.innerHTML = this.html;
    caretOnClick(wrap, view, (e) => {
      const start = view.posAtDOM(wrap);
      const cell = (e.target as HTMLElement).closest('td,th') as HTMLTableCellElement | null;
      if (!cell) return start;
      const row = cell.parentElement as HTMLTableRowElement;
      const rowIdx = Array.prototype.indexOf.call(row.parentElement?.children ?? [], row);
      // tbody rows continue after the header row
      const inBody = row.parentElement?.tagName === 'TBODY';
      const map = this.rows[inBody ? rowIdx + 1 : rowIdx];
      return map ? start + map[Math.min(cell.cellIndex, map.length - 1)] : start;
    });
    return wrap;
  }
}

class MathWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly html: string, // pre-rendered by renderMath — never a ParseError here
    readonly display: boolean,
  ) {
    super();
  }
  eq(o: MathWidget): boolean {
    return o.src === this.src && o.display === this.display;
  }
  ignoreEvent(e: Event): boolean {
    return e.type !== 'mousedown'; // a mouse press is CodeMirror's: see mathPress
  }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.display ? 'div' : 'span');
    el.className = this.display ? 'cm-math-block' : 'cm-math-inline';
    el.innerHTML = this.html;
    caretOnClick(el, view, () => view.posAtDOM(el), true);
    return el;
  }
}

// ---------- decoration build ----------
export type OpenLink = (href: string) => boolean;

// render memos keyed by source text (so they never go stale); dropped
// wholesale past a size cap instead of being cleared on every keystroke
const MEMO_MAX = 500;
const tableMemo = new Map<string, string>();
const mathMemo = new Map<string, string | null>(); // null = render error

function memo<V>(m: Map<string, V>, key: string, make: () => V): V {
  if (m.has(key)) return m.get(key) as V;
  if (m.size >= MEMO_MAX) m.clear();
  const v = make();
  m.set(key, v);
  return v;
}

function renderMath(src: string, display: boolean): string | null {
  return memo(mathMemo, (display ? 'd:' : 'i:') + src, () => {
    try {
      return renderKatex(src, { displayMode: display, throwOnError: true });
    } catch {
      return null; // bad LaTeX — callers fall back to the raw source
    }
  });
}

// inline math: single dollars (not $$), not after an escape or another dollar;
// requires a non-space after the opening and before the closing dollar so
// currency text ("costs $5 and $10") stays prose
const INLINE_MATH = /(?<![$\\])\$(?!\s)((?:\\.|[^$\n])+?)(?<!\s)\$(?!\$)/g;

type Preview = { deco: DecorationSet; atom: DecorationSet; reveal: number };

// the revealed line number (0 = none): the selection head's line while focused
function revealOf(state: EditorState): number {
  return state.field(focusField) ? state.doc.lineAt(state.selection.main.head).number : 0;
}

function buildDeco(state: EditorState, reveal: number): Preview {
  const doc = state.doc;
  const rl = reveal ? doc.line(reveal) : null;
  const deco: DecoRange[] = [];
  const atom: DecoRange[] = [];
  const active = (from: number, to: number): boolean =>
    !!rl && from <= rl.to && to >= rl.from;
  const hide = (from: number, to: number): void => {
    deco.push({ from, to, value: Decoration.replace({}) });
  };
  const hideWidget = (from: number, to: number, d: Decoration, atomic = false): void => {
    deco.push({ from, to, value: d });
    if (atomic) atom.push({ from, to, value: d });
  };
  const lineClass = (at: number, cls: string): void => {
    deco.push({ from: at, to: at, value: Decoration.line({ class: cls }) });
  };

  // inline markdown: images, links, code, bold, italic, strike
  function scanInline(text: string, base: number): void {
    const taken: [number, number][] = [];
    const free = (a: number, b: number): boolean => !taken.some(([x, y]) => a < y && b > x);
    const take = (a: number, b: number): void => {
      taken.push([a, b]);
    };
    const mark = (from: number, to: number, cls: string, attrs?: Record<string, string>): void => {
      deco.push({
        from,
        to,
        value: Decoration.mark({ class: cls, attributes: attrs }),
      });
    };
    // a span wrapped in n-char delimiters: hide both, style the inside
    const wrapped = (re: RegExp, n: number, cls: string): void => {
      for (const m of text.matchAll(re)) {
        const a = m.index;
        const b = a + m[0].length;
        if (!free(a, b)) continue;
        take(a, b);
        hide(base + a, base + a + n);
        hide(base + b - n, base + b);
        mark(base + a + n, base + b - n, cls);
      }
    };

    for (const m of text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)) {
      if (!free(m.index, m.index + m[0].length)) continue;
      take(m.index, m.index + m[0].length);
      hideWidget(
        base + m.index,
        base + m.index + m[0].length,
        Decoration.replace({ widget: new ImgWidget(m[1], m[2]) }),
      );
    }
    for (const m of text.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
      if (!free(m.index, m.index + m[0].length)) continue;
      const txtFrom = m.index + 1;
      const txtTo = txtFrom + m[1].length;
      take(m.index, m.index + m[0].length);
      hide(base + m.index, base + txtFrom); // '['
      mark(base + txtFrom, base + txtTo, 'cm-link', { title: m[2], 'data-href': m[2] });
      hide(base + txtTo, base + m.index + m[0].length); // '](url)'
    }
    wrapped(/`([^`\n]+)`/g, 1, 'cm-code');
    for (const m of text.matchAll(INLINE_MATH)) {
      const a = m.index;
      const b = a + m[0].length;
      if (!free(a, b)) continue; // inside code spans/links/images: leave alone
      take(a, b);
      const html = renderMath(m[1], false);
      if (html === null) {
        mark(base + a, base + b, 'cm-math-err'); // bad LaTeX: raw source, error styling
        continue;
      }
      hideWidget(
        base + a,
        base + b,
        Decoration.replace({ widget: new MathWidget(m[1], html, false) }),
      );
    }
    wrapped(/\*\*([^*\n]+)\*\*/g, 2, 'cm-strong');
    wrapped(/(?<=[\s(>]|^)\*(?=\S)([^*\n]+?)(?<=\S)\*(?!\*)/g, 1, 'cm-em');
    wrapped(/(?<=[\s(>]|^)_(?=\S)([^_\n]+?)(?<=\S)_(?![\w])/g, 1, 'cm-em');
    wrapped(/~~([^~\n]+)~~/g, 2, 'cm-strike');
  }

  // line snapshot with fenced-code state: a fence closes only with the same
  // marker character it opened with (``` vs ~~~) and at least its length
  const lines: { text: string; from: number; to: number; fenced: boolean }[] = [];
  let fence = '';
  for (let i = 1; i <= doc.lines; i++) {
    const l = doc.line(i);
    const fm = /^\s*(`{3,}|~{3,})/.exec(l.text);
    let fenced = !!fence;
    if (fm) {
      if (!fence) {
        fence = fm[1];
        fenced = true;
      } else if (fm[1][0] === fence[0] && fm[1].length >= fence.length) {
        fence = '';
      }
    }
    lines.push({ text: l.text, from: l.from, to: l.to, fenced });
  }

  // table blocks → rendered table widget (raw when the cursor is inside)
  const skip = new Set<number>();
  let ti = 0;
  while (ti < lines.length) {
    const a = lines[ti];
    if (a.fenced || !a.text.trim() || !a.text.includes('|')) {
      ti++;
      continue;
    }
    const sep = lines[ti + 1];
    if (sep && !sep.fenced && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(sep.text)) {
      let j = ti + 2;
      while (j < lines.length && !lines[j].fenced && lines[j].text.trim() && lines[j].text.includes('|')) j++;
      const blockFrom = a.from;
      const blockTo = lines[j - 1].to;
      if (!active(blockFrom, blockTo)) {
        const raw = doc.sliceString(blockFrom, blockTo);
        const html = memo(tableMemo, raw, () => marked.parse(raw) as string);
        // cell offsets in rendered order: header row first, then body rows
        // (the separator line at ti+1 renders nothing)
        const rows = [cellOffsets(a.text, a.from - blockFrom)];
        for (let k = ti + 2; k < j; k++) rows.push(cellOffsets(lines[k].text, lines[k].from - blockFrom));
        hideWidget(
          blockFrom,
          blockTo,
          Decoration.replace({ widget: new TableWidget(raw, html, rows), block: true }),
        );
        for (let k = ti; k < j; k++) skip.add(k);
      }
      ti = j;
      continue;
    }
    ti++;
  }

  // display math $$...$$ blocks — a paragraph on its own, may span lines;
  // skipped inside fenced code and on lines already claimed by a table
  let di = 0;
  while (di < lines.length) {
    const l = lines[di];
    if (l.fenced || skip.has(di)) {
      di++;
      continue;
    }
    const openM = /^(\s*)\$\$/.exec(l.text);
    if (!openM) {
      di++;
      continue;
    }
    let closeLine = -1;
    let closeAt = -1; // doc position of the closing '$$'
    const same = l.text.indexOf('$$', openM[1].length + 2);
    if (same !== -1 && /^\s*$/.test(l.text.slice(same + 2))) {
      closeLine = di;
      closeAt = l.from + same;
    } else {
      for (let j = di + 1; j < lines.length; j++) {
        if (lines[j].fenced) break;
        const k = lines[j].text.indexOf('$$');
        if (k === -1) continue;
        if (!/^\s*$/.test(lines[j].text.slice(k + 2))) break; // stray text: not a block
        closeLine = j;
        closeAt = lines[j].from + k;
        break;
      }
    }
    if (closeLine === -1) {
      di++;
      continue;
    }
    const blockFrom = l.from;
    const blockTo = lines[closeLine].to;
    const src = doc.sliceString(l.from + openM[1].length + 2, closeAt);
    const html = active(blockFrom, blockTo) ? undefined : renderMath(src, true);
    if (html) {
      hideWidget(
        blockFrom,
        blockTo,
        Decoration.replace({ widget: new MathWidget(src, html, true), block: true }),
      );
    } else {
      // revealed: math-tinted raw source; bad LaTeX: raw with error styling
      deco.push({
        from: blockFrom,
        to: blockTo,
        value: Decoration.mark({ class: html === null ? 'cm-math-err' : 'cm-math' }),
      });
    }
    for (let k = di; k <= closeLine; k++) skip.add(k);
    di = closeLine + 1;
  }

  // per-line block syntax. Line classes apply whether or not the line is
  // revealed — only the syntax characters toggle, never the line's geometry.
  lines.forEach((l, idx) => {
    if (skip.has(idx)) return;
    const live = active(l.from, l.to);
    if (l.fenced) {
      lineClass(l.from, 'cm-fenced');
      if (!live) {
        const fm = /^(\s*)(`{3,}|~{3,})/.exec(l.text);
        if (fm) hide(l.from + fm[1].length, l.to); // hide ``` markers + info string
      }
      return;
    }

    const text = l.text;
    const head = /^(\s*)(#{1,6})(\s+)/.exec(text);
    const hr =
      !head &&
      /^\s*(---+|\*\*\*+|___+)\s*$/.test(text) &&
      (idx === 0 || !lines[idx - 1].text.trim()); // `---` right after text = setext heading
    const quote = !head && !hr ? /^(\s*)((?:>\s*)+)/.exec(text) : null;
    const li = !head && !hr && !quote ? /^(\s*)([-*+])(\s+)(\[[ xX]\])?/.exec(text) : null;

    if (head) lineClass(l.from, `cm-h${Math.min(head[2].length, 4)}`);
    if (quote) lineClass(l.from, 'cm-quote');
    if (li) lineClass(l.from, 'cm-li');

    if (live) {
      // cursor's line: raw markdown — still tag inline math so it reads as math
      for (const m of text.matchAll(INLINE_MATH)) {
        deco.push({
          from: l.from + m.index,
          to: l.from + m.index + m[0].length,
          value: Decoration.mark({ class: 'cm-math' }),
        });
      }
      return;
    }

    if (head) {
      const e = head[1].length + head[2].length + head[3].length;
      hide(l.from + head[1].length, l.from + e);
      scanInline(text.slice(e), l.from + e);
    } else if (hr) {
      hideWidget(l.from, l.to, Decoration.replace({ widget: new HrWidget() }));
    } else if (quote) {
      const e = quote[1].length + quote[2].length;
      hide(l.from + quote[1].length, l.from + e);
      scanInline(text.slice(e), l.from + e);
    } else if (li) {
      const s = li[1].length;
      hideWidget(l.from + s, l.from + s + 1, Decoration.replace({ widget: new BulletWidget() }));
      let after = s + 1 + li[3].length;
      if (li[4]) {
        hideWidget(
          l.from + after,
          l.from + after + 3,
          Decoration.replace({ widget: new CheckboxWidget(li[4][1] !== ' ') }),
          true, // the only atomic range: the box is one interactive object
        );
        after += 3;
      }
      scanInline(text.slice(after), l.from + after);
    } else {
      scanInline(text, l.from);
    }
  });

  return {
    deco: RangeSet.of(deco, true),
    atom: RangeSet.of(atom, true),
    reveal,
  };
}

export function createPreview(onOpenLink: OpenLink): Extension[] {
  const previewField = StateField.define<Preview>({
    create: (s) => buildDeco(s, revealOf(s)),
    update(prev, tr) {
      // frozen while a mouse button is down (unless the text itself changed)
      const pin = tr.state.field(pointerField);
      const reveal = pin !== null && !tr.docChanged ? pin : revealOf(tr.state);
      // a cursor move within the revealed line changes nothing
      if (!tr.docChanged && reveal === prev.reveal) return prev;
      return buildDeco(tr.state, reveal);
    },
  });

  // ↑/↓: native visual-line motion (wrapping and the pixel goal column are
  // CodeMirror's), except that native motion leaps over block widgets — a move
  // that would cross a rendered table/$$ block lands on its edge line instead
  // (first line going down, last line going up), which reveals it raw. The
  // goal column rides along, so the next press continues at the same x.
  function vertical(view: EditorView, forward: boolean, extend: boolean): boolean {
    const { state } = view;
    const range = state.selection.main;
    if (state.selection.ranges.length !== 1 || (!extend && !range.empty)) return false;
    const next = view.moveVertically(range, forward);
    // between() over-reports (it binary-searches range ends, which aren't
    // sorted) — so every bound is checked here explicitly: only a block that
    // lies between the start and the native target was actually crossed
    let stop = -1;
    state.field(previewField).deco.between(
      Math.min(range.head, next.head),
      Math.max(range.head, next.head),
      (from, to, d) => {
        if (!d.spec.block) return;
        if (forward && from >= range.head && from <= next.head && (stop < 0 || from < stop)) stop = from;
        if (!forward && to <= range.head && to >= next.head) stop = Math.max(stop, state.doc.lineAt(to).from);
      },
    );
    const head = stop < 0 ? next.head : stop;
    view.dispatch({
      selection: extend
        ? EditorSelection.range(range.anchor, head, next.goalColumn)
        : EditorSelection.cursor(head, 0, undefined, next.goalColumn),
      scrollIntoView: true,
      userEvent: 'select',
    });
    return true;
  }

  // a mouse press on a rendered formula: the caret goes to the formula's start
  // (or its end, pressed on the right half), which reveals it raw at once;
  // dragging then selects the raw text from there like any other text
  const mathPress = EditorView.mouseSelectionStyle.of((view, e) => {
    if (e.button !== 0 || e.shiftKey || e.detail > 1) return null;
    const el = (e.target as HTMLElement).closest?.(MATH_SEL) as HTMLElement | null;
    if (!el) return null;
    const from = view.posAtDOM(el);
    let to = -1;
    view.state.field(previewField).deco.between(from, from, (f, t, d) => {
      if (f === from && d.spec.widget instanceof MathWidget) to = t;
    });
    if (to < 0) return null;
    const box = el.getBoundingClientRect(); // display math is centred: halves still match
    let anchor = e.clientX > box.left + box.width / 2 ? to : from;
    // reveal the formula's line now and hold it for the whole drag: following
    // the head instead re-rendered the formula whenever the drag left its line,
    // the reflow pulled the head back, and the formula flickered every frame
    view.dispatch({ effects: setPointer.of(view.state.doc.lineAt(from).number) });
    return {
      get: (cur) =>
        cur === e
          ? EditorSelection.single(anchor)
          : EditorSelection.single(anchor, view.posAtCoords({ x: cur.clientX, y: cur.clientY }, false)),
      update: (u) => {
        if (u.docChanged) anchor = u.changes.mapPos(anchor);
      },
    };
  });

  return [
    focusField,
    pointerField,
    mathPress,
    EditorView.focusChangeEffect.of((_s, focusing) => setFocus.of(focusing)),
    pointerWatch,
    Prec.highest(
      keymap.of([
        { key: 'ArrowDown', run: (v) => vertical(v, true, false) },
        { key: 'ArrowUp', run: (v) => vertical(v, false, false) },
        { key: 'Shift-ArrowDown', run: (v) => vertical(v, true, true) },
        { key: 'Shift-ArrowUp', run: (v) => vertical(v, false, true) },
      ]),
    ),
    markdown({ codeLanguages: languages }),
    previewField,
    EditorView.decorations.compute([previewField], (s) => s.field(previewField).deco),
    EditorView.atomicRanges.compute([previewField], (s) => () => s.field(previewField).atom),
    // ctrl/cmd+click on a link opens it (external → new tab, relative .md → in-app)
    EditorView.domEventHandlers({
      mousedown(e) {
        if (!(e.metaKey || e.ctrlKey)) return false;
        const el = (e.target as HTMLElement).closest?.('.cm-link') as HTMLElement | null;
        const href = el?.getAttribute('data-href');
        if (!href) return false;
        e.preventDefault();
        onOpenLink(href);
        return true;
      },
    }),
    syntaxHighlighting(
      HighlightStyle.define([
        { tag: [t.keyword, t.operator, t.moduleKeyword], color: 'var(--accent)' },
        { tag: [t.comment, t.meta], color: 'var(--muted)', fontStyle: 'italic' },
        { tag: [t.string, t.special(t.string)], color: 'var(--fg)' },
        { tag: [t.number, t.bool, t.atom], color: 'var(--accent)' },
        { tag: t.definition(t.variableName), color: 'var(--fg)' },
      ]),
    ),
  ];
}
