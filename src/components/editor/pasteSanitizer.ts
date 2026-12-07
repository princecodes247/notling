import { Fragment, Slice } from 'prosemirror-model';
import type { ResolvedPos } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';

const INLINE_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
]);

const LIST_ITEM_BLOCK_TYPES = new Set([
  'checkListItem',
  'bulletListItem',
  'numberedListItem',
]);

/**
 * Sanitizes BlockNote internal clipboard HTML before ProseMirror parses it.
 *
 * 1. Fixes BlockNote 0.23.x + prosemirror-model >= 1.25.0 double/triple-parsing:
 *    BlockNote 0.23's default block `parseHTML` rules match `div[data-content-type=...]`
 *    without a `contentElement`, while also matching the inner `<p>`, `<h1-3>`, and
 *    `<input type="checkbox">` elements. Under prosemirror-model >= 1.25, those inner
 *    elements get hoisted out as sibling blocks inside a single `blockContainer`, causing:
 *      - pasted inline text to jump to the next line as an indented child block (`blockGroup`),
 *      - pastes on empty checklists / checklist copies to throw a `fillBefore` null error.
 *    Unwrapping `.bn-inline-content` directly into `div[data-content-type=...]` (and
 *    removing the redundant `<input type="checkbox">` while preserving `data-checked`)
 *    restores exact 1-to-1 node parsing for all inline block types.
 *
 * 2. Preserves empty list/checklist items (`checkListItem`, `bulletListItem`,
 *    `numberedListItem`) when pasting a single inline block so the checkbox/bullet
 *    isn't replaced by a plain paragraph.
 */
export function sanitizeBlockNotePastedHTML(html: string, view?: EditorView): string {
  if (!html || typeof DOMParser === 'undefined') {
    return html;
  }

  const sel = view?.state?.selection;
  const isInEmptyListItem = Boolean(
    sel &&
      sel.$from.sameParent(sel.$to) &&
      sel.$from.parent.content.size === 0 &&
      LIST_ITEM_BLOCK_TYPES.has(sel.$from.parent.type.name)
  );

  const hasBlockNoteContent = html.includes('data-content-type');
  if (!hasBlockNoteContent && !isInEmptyListItem) {
    return html;
  }

  const doc = new DOMParser().parseFromString(html, 'text/html');

  // 1. Unwrap `.bn-inline-content` (and strip `<input type="checkbox">`) inside BlockNote blocks
  if (hasBlockNoteContent) {
    const contentDivs = Array.from(doc.querySelectorAll('div[data-content-type]'));
    for (const div of contentDivs) {
      const contentType = div.getAttribute('data-content-type');
      if (!contentType || !INLINE_BLOCK_TYPES.has(contentType)) {
        continue;
      }

      if (contentType === 'checkListItem') {
        const checkboxes = Array.from(div.children).filter(
          (el) => el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'checkbox'
        );
        for (const checkbox of checkboxes) {
          if (
            (checkbox.hasAttribute('checked') || (checkbox as HTMLInputElement).checked) &&
            !div.hasAttribute('data-checked')
          ) {
            div.setAttribute('data-checked', 'true');
          }
          checkbox.remove();
        }
      }

      const inlineEl = Array.from(div.children).find(
        (el) =>
          el.classList.contains('bn-inline-content') ||
          (div.children.length === 1 && /^(P|H[1-6])$/.test(el.tagName))
      );

      if (inlineEl) {
        while (inlineEl.firstChild) {
          div.insertBefore(inlineEl.firstChild, inlineEl);
        }
        inlineEl.remove();
      }
    }
  }

  // 2. When pasting a single inline block into an empty list/checklist item,
  //    unwrap to inline content so ProseMirror keeps the target list/checklist block type.
  if (isInEmptyListItem) {
    const significantNodes = Array.from(doc.body.childNodes).filter(
      (n) => n.nodeType === 1 || (n.nodeType === 3 && /\S/.test(n.nodeValue || ''))
    );

    if (significantNodes.length === 1 && significantNodes[0].nodeType === 1) {
      const onlyEl = significantNodes[0] as HTMLElement;
      let inlineSource: HTMLElement | null = null;

      if (
        onlyEl.tagName === 'DIV' &&
        INLINE_BLOCK_TYPES.has(onlyEl.getAttribute('data-content-type') || '')
      ) {
        inlineSource = onlyEl;
      } else if (
        onlyEl.tagName === 'DIV' &&
        onlyEl.getAttribute('data-node-type') === 'blockOuter' &&
        !onlyEl.querySelector('[data-node-type="blockGroup"]')
      ) {
        const contentDivs = onlyEl.querySelectorAll('div[data-content-type]');
        if (
          contentDivs.length === 1 &&
          INLINE_BLOCK_TYPES.has(contentDivs[0].getAttribute('data-content-type') || '')
        ) {
          inlineSource = contentDivs[0] as HTMLElement;
        }
      } else if (
        onlyEl.tagName === 'P' &&
        !onlyEl.querySelector('div, p, ul, ol, li, table, pre, h1, h2, h3, h4, h5, h6')
      ) {
        inlineSource = onlyEl;
      }

      if (inlineSource) {
        const span = doc.createElement('span');
        span.setAttribute('data-pm-slice', '0 0 []');
        while (inlineSource.firstChild) {
          span.appendChild(inlineSource.firstChild);
        }
        return span.outerHTML;
      }
    }
  }

  return doc.body.innerHTML;
}

/**
 * Preserves empty checklist / bullet / numbered list items when pasting
 * single-line plain text (without newlines) into them.
 */
export function parseClipboardTextForEmptyListItem(
  text: string,
  $context: ResolvedPos
): Slice | undefined {
  if (
    text &&
    !/[\r\n]/.test(text) &&
    $context?.parent?.content?.size === 0 &&
    LIST_ITEM_BLOCK_TYPES.has($context.parent.type?.name)
  ) {
    return new Slice(
      Fragment.from($context.parent.type.schema.text(text, $context.marks())),
      0,
      0
    );
  }
  return undefined;
}
