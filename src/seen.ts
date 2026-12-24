import type { Locator, Page } from 'playwright-core';
import type { Target } from './types.ts';

/*
 * Whether a person looking at the page would see something. Stricter than "is this text in the page":
 * "Paid" is not in "Unpaid", "$10" is not in "$100", and text that is see-through, folded away, off the screen or only typed into a box doesn't count.
 */

/** Runs inside the page. Tells for each element whether it can be seen and has the text as whole words. */
function judge(elements: Element[], { wanted, placeOnly }: { wanted: string | null; placeOnly?: boolean }): boolean[] {
  const parentOf = (element: Element) => element.assignedSlot ?? element.parentElement ?? (element.getRootNode() as ShadowRoot).host ?? null;

  // Its parts are asked separately, because an element without a box of its own (display: contents) can have visible parts.
  const isShown = (element: Element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || getComputedStyle(element).display === 'contents';

  /** Only for screen readers. A box or field may be hidden like that on purpose, with something prettier in its place. */
  const isForReaders = (style: CSSStyleDeclaration, area: DOMRect) =>
    !placeOnly &&
    ((area.width <= 1 && style.overflowX !== 'visible') ||
      (area.height <= 1 && style.overflowY !== 'visible') ||
      /^rect\((0px|1px)(,? \1){3}\)$/.test(style.clip) ||
      /^inset\((50|100)%\)$/.test(style.clipPath));

  /** Follows the element outwards, keeping the part that no surrounding box cuts off. Scrolling can bring things back. */
  const isInReach = (element: Element): boolean => {
    let { left, right, top, bottom } = element.getBoundingClientRect();
    let position = getComputedStyle(element).position;
    for (let up: Element | null = element; up; up = parentOf(up)) {
      // What these two cut off is the window's business.
      if (up === document.body || up === document.documentElement) break;
      const style = getComputedStyle(up);
      const holds = style.position !== 'static' || style.transform !== 'none';
      // A box doesn't cut off what is positioned relative to something further out.
      if (up !== element && ((position === 'absolute' && !holds) || (position === 'fixed' && style.transform === 'none'))) continue;
      const area = up.getBoundingClientRect();
      if (style.display !== 'contents' && isForReaders(style, area)) return false;
      if (style.display !== 'inline' && style.display !== 'contents') {
        if (/auto|scroll/.test(style.overflowX) && up.scrollWidth > up.clientWidth) [left, right] = [area.left, area.right];
        else if (style.overflowX !== 'visible') [left, right] = [Math.max(left, area.left), Math.min(right, area.right)];
        if (/auto|scroll/.test(style.overflowY) && up.scrollHeight > up.clientHeight) [top, bottom] = [area.top, area.bottom];
        else if (style.overflowY !== 'visible') [top, bottom] = [Math.max(top, area.top), Math.min(bottom, area.bottom)];
        if (style.overflowX !== 'visible' && right - left < 1) return false;
        if (style.overflowY !== 'visible' && bottom - top < 1) return false;
      }
      if (up === element || holds) position = style.position;
      // Shown above everything else, whatever it is in.
      if (up.matches(':modal, :popover-open')) {
        position = 'fixed';
        break;
      }
    }
    // Nobody can scroll to something that is fixed outside the window.
    if (position === 'fixed') return left < innerWidth && right > 0 && top < innerHeight && bottom > 0;
    return right + scrollX > 0 && bottom + scrollY > 0;
  };

  // Some scripts are written without spaces, so there a neighbouring letter means nothing.
  const isWord = (char = '') => /[\p{L}\p{N}]/u.test(char) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(char);
  const tidy = (text: string) => text.replace(/\s+/g, ' ');

  const hasWords = (element: Element, words: string): boolean => {
    let text = '';
    /** Where a new element's text begins. "Sign in" + "Wrong" are two texts, even with no space between them. */
    const edges = new Set<number>([0]);
    const read = (node: Node) => {
      if (node instanceof Text) {
        const piece = tidy(node.data);
        text += text.endsWith(' ') ? piece.trimStart() : piece;
      } else if (node instanceof Element && !/^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/.test(node.tagName)) {
        // "Total: $42" is not there for a person who can't see the "$42".
        if (node !== element && !isShown(node)) return;
        edges.add(text.length);
        for (const child of (node.shadowRoot ?? node).childNodes) read(child);
        edges.add(text.length);
      }
    };
    if (element instanceof HTMLInputElement) text = tidy(element.value);
    else read(element);
    edges.add(text.length);

    const page = text.toLowerCase();
    const find = tidy(words).trim().toLowerCase();
    for (let start = page.indexOf(find); start >= 0; start = page.indexOf(find, start + 1)) {
      const end = start + find.length;
      const cutsWord = (at: number, inner: string | undefined, outer: string | undefined) => !edges.has(at) && isWord(inner) && isWord(outer);
      // "$10" is "$10.00", but not "$10.50" or "$10,000".
      const more = /^[.,]\d+/.exec(page.slice(end))?.[0];
      const cutsNumber = /\d/.test(find.at(-1)!) && more !== undefined && !/^.0{1,2}$/.test(more) && !edges.has(end);
      const cutsNumberBefore = /\d/.test(find[0]!) && /\d[.,]$/.test(page.slice(Math.max(0, start - 2), start)) && !edges.has(start);
      if (cutsWord(start, find[0], page[start - 1]) || cutsWord(end, find.at(-1), page[end])) continue;
      // "$15" is not "-$15".
      const isNegative = /^[\d\p{Sc}]/u.test(find) && /(^|\s)[-−]$/.test(page.slice(Math.max(0, start - 2), start));
      if (cutsNumber || cutsNumberBefore || isNegative) continue;
      return true;
    }
    return false;
  };

  return elements.map((element) => isInReach(element) && (placeOnly || isShown(element)) && (wanted === null || hasWords(element, wanted)));
}

export async function seenNow(page: Page, target: Target, find: (target: Exclude<Target, string>) => Locator): Promise<boolean> {
  const { nth = 1, ...rest } = typeof target === 'string' ? { text: target } : target;
  const seen = await find(rest).evaluateAll(judge, { wanted: rest.text ?? null });
  return seen.filter(Boolean).length >= nth;
}

/** Whether a person could get to the only thing found, by scrolling if need be. Not if a surrounding box hides it. */
export async function isInReach(found: Locator): Promise<boolean> {
  const all = await found.evaluateAll(judge, { wanted: null, placeOnly: true });
  return all.length !== 1 || all[0]!;
}
