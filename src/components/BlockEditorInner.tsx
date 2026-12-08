import React, { useEffect, useLayoutEffect, useCallback, useRef, useState, useMemo } from 'react';
import * as Y from 'yjs';
import {
  useCreateBlockNote,
  SideMenuController,
  SideMenu,
  DragHandleMenu,
  SuggestionMenuController,
  FormattingToolbarController,
  FormattingToolbar,
  getFormattingToolbarItems,
  LinkToolbarController,
  getDefaultReactSlashMenuItems,
  useComponentsContext,
  useBlockNoteEditor,
  useSelectedBlocks,
  useDictionary,
} from '@blocknote/react';
import { filterSuggestionItems, checkBlockIsFileBlock } from '@blocknote/core';
import { BlockNoteView } from '@blocknote/mantine';
import '@blocknote/mantine/style.css';
import type { Page } from '~/db/schema';
import { useStatusStore } from '~/store/statusStore';
import { useNavigationStore } from '~/store/navigationStore';
import { updatePageContent, syncPageUpdate, type PageTreeNode, type WorkspaceUserItem } from '~/server/pages';
import { getSession } from '~/server/auth';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { useCollaboration } from '~/lib/collaboration';
import { getOfflineDraft, saveOfflineDraft, clearOfflineDraft, hasOfflineDraft } from '~/lib/offlineStorage';
import { broadcastPageUpdate } from '~/lib/broadcastSync';
import { useNavigate } from '@tanstack/react-router';
import { useTheme } from '~/context/ThemeContext';
import { PageMentionTooltip, type MentionSuggestionItem } from '~/components/PageMentionTooltip';
import { useDragPaint } from '~/hooks/useDragPaint';
import { useMarqueeSelect } from '~/hooks/useMarqueeSelect';
import { MobileEditorToolbar } from './MobileEditorToolbar';
import { useIsMobile } from '~/hooks/useIsMobile';
import { createDatabase } from '~/server/databases';
import {
  Search,
  ChevronRight,
  RefreshCw,
  Palette,
  Link,
  Copy,
  Trash2,
  Type,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  CheckSquare,
  Code,
  Quote,
  Check,
  AtSign,
  Image as ImageIcon,
  Video as VideoIcon,
  FileText as FileTextIcon,
  Camera as CameraIcon,
  Sparkles as SparklesIcon,
  Table as TableIcon,
  Kanban as KanbanIcon,
  Scissors,
  ClipboardPaste,
} from 'lucide-react';
import { MediaPickerModal, type MediaInsertPayload } from '~/components/MediaPickerModal';
import { FindAndReplaceBar } from './editor/FindAndReplaceBar';
import {
  sanitizeBlockNotePastedHTML,
  parseClipboardTextForEmptyListItem,
} from './editor/pasteSanitizer';
import type { SessionData } from '#/lib/types';

interface BlockEditorInnerProps {
  page: Page;
  readOnly?: boolean;
}

export function cloneBlocksWithoutIds(blocks: any[]): any[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.map((b) => {
    if (!b || typeof b !== 'object') return b;
    const { id, ...rest } = b;
    if (rest.children && Array.isArray(rest.children)) {
      rest.children = cloneBlocksWithoutIds(rest.children);
    }
    return rest;
  });
}

export async function copyBlocksToClipboard(blocks: any[], editor: any): Promise<void> {
  if (!blocks || blocks.length === 0) return;
  const clonedBlocks = cloneBlocksWithoutIds(blocks);

  (window as any).__notlingIsCustomBlockCopying = true;
  (window as any).__notlingCopiedBlocks = clonedBlocks;
  setTimeout(() => {
    (window as any).__notlingIsCustomBlockCopying = false;
  }, 300);

  let plainText = extractPlainTextFromBlocks(blocks);
  let markdown = '';
  let html = '';

  if (editor) {
    try {
      markdown = await editor.blocksToMarkdownLossy(blocks);
    } catch {
      markdown = plainText;
    }
    try {
      html = await editor.blocksToHTMLLossy(blocks);
    } catch {
      html = markdown ? `<p>${markdown.replace(/\n/g, '<br/>')}</p>` : '';
    }
  }

  const encodedBlocks = encodeURIComponent(JSON.stringify(clonedBlocks));
  const wrappedHtml = `<div data-notling-blocks="${encodedBlocks}">${html || plainText}</div>`;
  (window as any).__notlingCopiedBlocksPlainText = plainText || markdown || '';

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
      const items: Record<string, Blob> = {
        'text/plain': new Blob([plainText || markdown || ' '], { type: 'text/plain' }),
        'text/html': new Blob([wrappedHtml], { type: 'text/html' }),
      };
      await navigator.clipboard.write([new ClipboardItem(items)]);
      return;
    }
  } catch (err) {
    console.warn('ClipboardItem write failed, falling back to writeText:', err);
  }

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(plainText || markdown || '');
    }
  } catch (err) {
    console.error('Failed to copy blocks to clipboard:', err);
  }
}

function getBlocksFromClipboardEventSync(
  e?: React.ClipboardEvent | ClipboardEvent
): any[] | null {
  // 1. Check event clipboardData HTML for data-notling-blocks
  let html = '';
  let plainText = '';
  let hasBlockNoteHtml = false;
  if (e && e.clipboardData) {
    try {
      html = e.clipboardData.getData('text/html') || '';
      plainText = e.clipboardData.getData('text/plain') || '';
      hasBlockNoteHtml = e.clipboardData.types.includes('blocknote/html');
    } catch {
      // fallback
    }
  }

  if (html) {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');
      const el = doc.querySelector('[data-notling-blocks]');
      if (el) {
        const raw = el.getAttribute('data-notling-blocks');
        if (raw) {
          const parsed = JSON.parse(decodeURIComponent(raw));
          if (Array.isArray(parsed) && parsed.length > 0) {
            return cloneBlocksWithoutIds(parsed);
          }
        }
      }
    } catch (err) {
      console.warn('Failed to parse data-notling-blocks from HTML:', err);
    }
  }

  // 2. In-memory cache fallback (only when clipboard event does not carry different content)
  const memoryBlocks = (window as any).__notlingCopiedBlocks;
  if (Array.isArray(memoryBlocks) && memoryBlocks.length > 0) {
    if (!e) {
      return cloneBlocksWithoutIds(memoryBlocks);
    }
    const savedPlain = (window as any).__notlingCopiedBlocksPlainText || '';
    if (!hasBlockNoteHtml && !html && (!plainText || plainText === savedPlain)) {
      return cloneBlocksWithoutIds(memoryBlocks);
    }
  }

  return null;
}

export async function getBlocksFromClipboard(
  e?: React.ClipboardEvent | ClipboardEvent,
  _editor?: any
): Promise<any[] | null> {
  const syncBlocks = getBlocksFromClipboardEventSync(e);
  if (syncBlocks && syncBlocks.length > 0) {
    return syncBlocks;
  }

  // 3. Fallback when e is not passed: read from navigator.clipboard
  if (!e && typeof navigator !== 'undefined' && navigator.clipboard) {
    try {
      if (navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          if (item.types.includes('text/html')) {
            const blob = await item.getType('text/html');
            const htmlText = await blob.text();
            const parser = new DOMParser();
            const doc = parser.parseFromString(htmlText, 'text/html');
            const el = doc.querySelector('[data-notling-blocks]');
            if (el) {
              const raw = el.getAttribute('data-notling-blocks');
              if (raw) {
                const parsed = JSON.parse(decodeURIComponent(raw));
                if (Array.isArray(parsed) && parsed.length > 0) {
                  return cloneBlocksWithoutIds(parsed);
                }
              }
            }
          }
        }
      }
    } catch {
      // Ignore clipboard read permission failures
    }
  }

  return null;
}

function extractPlainTextFromBlocks(blocks: any[]): string {
  let text = '';
  if (!Array.isArray(blocks)) return '';
  for (const block of blocks) {
    if (block.content && Array.isArray(block.content)) {
      for (const item of block.content) {
        if (item.text) text += item.text + ' ';
      }
    }
    if (block.children && Array.isArray(block.children)) {
      text += extractPlainTextFromBlocks(block.children) + ' ';
    }
  }
  return text.trim();
}

function isBlocksArrayEmpty(blocks: any[]): boolean {
  if (!blocks || !Array.isArray(blocks) || blocks.length === 0) return true;
  if (blocks.length === 1) {
    const first = blocks[0];
    const hasNoContent = !first.content || (Array.isArray(first.content) && first.content.length === 0);
    const hasNoText = !first.text && extractPlainTextFromBlocks(blocks).trim().length === 0;
    const hasNoChildren = !first.children || (Array.isArray(first.children) && first.children.length === 0);
    if ((first.type === 'paragraph' || !first.type) && hasNoContent && hasNoText && hasNoChildren) {
      return true;
    }
  }
  return false;
}

// Canonical JSON serializer that recursively sorts object keys so that
// Postgres jsonb-reordered objects match JavaScript-ordered objects deterministically.
function canonicalJson(obj: any): string {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

function areBlocksEqual(a: any[] | null | undefined, b: any[] | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  return canonicalJson(a) === canonicalJson(b);
}

function getBlockStats(block: any): { words: number; chars: number } {
  let text = '';
  if (Array.isArray(block?.content)) {
    for (const item of block.content) {
      if (item.text) text += item.text + ' ';
    }
  } else if (typeof block?.content === 'string') {
    text = block.content;
  }
  const clean = text.trim();
  const chars = clean.length;
  const words = clean ? clean.split(/\s+/).filter(Boolean).length : 0;
  return { words, chars };
}

function applyBlockHighlight(blockId: string | undefined, highlight: boolean, editor?: any) {
  if (!blockId) return;

  const selector = `[data-id="${blockId}"], [data-block-id="${blockId}"]`;
  let elements = Array.from(document.querySelectorAll(selector)) as HTMLElement[];

  if (elements.length === 0) {
    const all = Array.from(document.querySelectorAll('[data-id]'));
    const match = all.find((el) => el.getAttribute('data-id') === String(blockId));
    if (match) {
      const parent = (match.closest('.bn-block-outer') || match.closest('.bn-block') || match) as HTMLElement;
      elements = [parent];
    }
  }

  if (elements.length === 0 && editor?.sideMenu?.state?.referencePos) {
    const rect = editor.sideMenu.state.referencePos;
    const el = document.elementFromPoint(rect.left + 35, rect.top + 10);
    if (el) {
      const container = (el.closest('.bn-block-outer') || el.closest('.bn-block') || el) as HTMLElement;
      if (container) elements = [container];
    }
  }

  elements.forEach((outerEl) => {
    if (highlight) {
      outerEl.classList.add('bn-block-selected-highlight');
    } else {
      outerEl.classList.remove('bn-block-selected-highlight');
    }

    const targetNodes = [
      outerEl,
      ...Array.from(
        outerEl.querySelectorAll('.bn-block, .bn-block-content, .bn-inline-content, p, h1, h2, h3, li, div, span')
      ),
    ] as HTMLElement[];

    targetNodes.forEach((node) => {
      if (highlight) {
        node.classList.add('bn-block-selected-highlight');
        node.style.setProperty('background-color', '#dbeafe', 'important');
        node.style.setProperty('border-radius', '6px', 'important');
      } else {
        node.classList.remove('bn-block-selected-highlight');
        node.style.removeProperty('background-color');
        node.style.removeProperty('border-radius');
      }
    });
  });
}

interface FlyoutSubmenuProps {
  children: React.ReactNode;
  className?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

const FlyoutSubmenu: React.FC<FlyoutSubmenuProps> = ({
  children,
  className = '',
  onMouseEnter,
  onMouseLeave,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [positionStyle, setPositionStyle] = useState<React.CSSProperties>({
    opacity: 0,
    top: 0,
    left: '100%',
  });

  const updatePosition = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    const parentEl = el.parentElement;
    if (!parentEl) return;

    const parentRect = parentEl.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;

    const margin = 6;
    const padding = 12;

    const style: React.CSSProperties = {
      opacity: 1,
    };

    // Horizontal placement: check if opening to the right fits in viewport
    const flyoutWidth = rect.width || 208;
    const spaceOnRight = vw - parentRect.right;
    const spaceOnLeft = parentRect.left;

    if (spaceOnRight < flyoutWidth + padding && spaceOnLeft >= flyoutWidth + padding) {
      style.left = 'auto';
      style.right = '100%';
      style.marginLeft = undefined;
      style.marginRight = `${margin}px`;
    } else if (spaceOnRight < flyoutWidth + padding && spaceOnLeft > spaceOnRight) {
      style.left = 'auto';
      style.right = '100%';
      style.marginLeft = undefined;
      style.marginRight = `${margin}px`;
    } else {
      style.left = '100%';
      style.right = 'auto';
      style.marginRight = undefined;
      style.marginLeft = `${margin}px`;
    }

    // Vertical placement: adjust translateY to prevent clipping top or bottom
    const flyoutHeight = rect.height;
    const flyoutTopInViewport = parentRect.top;
    const flyoutBottomInViewport = flyoutTopInViewport + flyoutHeight;

    let deltaY = 0;

    if (flyoutBottomInViewport > vh - padding) {
      deltaY = (vh - padding) - flyoutBottomInViewport;
    }

    if (flyoutTopInViewport + deltaY < padding) {
      deltaY = padding - flyoutTopInViewport;
      const maxAvailableHeight = vh - padding * 2;
      style.maxHeight = `${maxAvailableHeight}px`;
      style.overflowY = 'auto';
    }

    if (deltaY !== 0) {
      style.transform = `translateY(${deltaY}px)`;
    }

    setPositionStyle(style);
  }, []);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition]);

  useEffect(() => {
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [updatePosition]);

  return (
    <div
      ref={containerRef}
      className={`absolute top-0 z-[60] bg-white border border-neutral-200/90 shadow-lg rounded-lg text-xs font-sans p-1.5 select-none ${className}`}
      style={positionStyle}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {children}
    </div>
  );
};

interface CustomActionMenuProps {
  editor: any;
  block: any;
  freezeMenu?: () => void;
  unfreezeMenu?: () => void;
  userName?: string | null;
  pageUpdatedAt?: Date | string | null;
  onContentChange?: () => void;
  onOpenMentionModal?: () => void;
  onOpenMediaPicker?: (tab: 'upload' | 'link' | 'unsplash' | 'giphy') => void;
}

const CustomActionMenu: React.FC<CustomActionMenuProps> = ({
  editor,
  block,
  freezeMenu,
  unfreezeMenu,
  userName,
  pageUpdatedAt,
  onContentChange,
  onOpenMentionModal,
  onOpenMediaPicker,
}) => {
  const [search, setSearch] = useState('');
  const [openFlyout, setOpenFlyout] = useState<null | 'turnInto' | 'color'>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedBlock, setCopiedBlock] = useState(false);
  const flyoutTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Highlight active block while handle context menu is open
  useEffect(() => {
    if (!block?.id) return;
    const raf = requestAnimationFrame(() => {
      applyBlockHighlight(block.id, true);
    });
    return () => {
      cancelAnimationFrame(raf);
      applyBlockHighlight(block.id, false, editor);
    };
  }, [block?.id, editor]);

  const finishAction = () => {
    try {
      applyBlockHighlight(block?.id, false, editor);
      (unfreezeMenu || editor?.sideMenu?.unfreezeMenu)?.();
      editor?.focus?.();
    } catch {
      // fallback
    }
  };

  const stats = useMemo(() => getBlockStats(block), [block]);

  const blockTypeLabels: Record<string, string> = {
    paragraph: 'Text',
    heading: `Heading ${block?.props?.level || 1}`,
    bulletListItem: 'Bulleted list',
    numberedListItem: 'Numbered list',
    checkListItem: 'To-do list',
    codeBlock: 'Code',
    quote: 'Quote',
  };

  const currentTypeLabel = blockTypeLabels[block?.type] || 'Text';

  const turnIntoOptions = [
    { type: 'paragraph', label: 'Text', icon: Type },
    { type: 'heading', level: 1, label: 'Heading 1', icon: Heading1 },
    { type: 'heading', level: 2, label: 'Heading 2', icon: Heading2 },
    { type: 'heading', level: 3, label: 'Heading 3', icon: Heading3 },
    { type: 'bulletListItem', label: 'Bulleted list', icon: List },
    { type: 'numberedListItem', label: 'Numbered list', icon: ListOrdered },
    { type: 'checkListItem', label: 'To-do list', icon: CheckSquare },
    { type: 'codeBlock', label: 'Code', icon: Code },
    { type: 'quote', label: 'Quote', icon: Quote },
  ];

  const filteredTurnInto = turnIntoOptions.filter((opt) =>
    opt.label.toLowerCase().includes(search.toLowerCase())
  );

  const handleTurnInto = (option: typeof turnIntoOptions[0]) => {
    try {
      editor.updateBlock(block, {
        type: option.type,
        ...(option.level ? { props: { ...block.props, level: option.level } } : {}),
      });
      finishAction();
    } catch (err) {
      console.error(err);
    }
  };

  const handleCopyBlock = async () => {
    try {
      await copyBlocksToClipboard([block], editor);
      setCopiedBlock(true);
      setTimeout(() => {
        setCopiedBlock(false);
        finishAction();
      }, 700);
    } catch (err) {
      console.error('Failed to copy block:', err);
    }
  };

  const handleCutBlock = async () => {
    try {
      await copyBlocksToClipboard([block], editor);
      editor.removeBlocks([block]);
      onContentChange?.();
      finishAction();
    } catch (err) {
      console.error('Failed to cut block:', err);
    }
  };

  const handlePasteBelow = async () => {
    try {
      const blocksToInsert = await getBlocksFromClipboard(undefined, editor);
      if (blocksToInsert && blocksToInsert.length > 0) {
        editor.insertBlocks(blocksToInsert, block.id, 'after');
        onContentChange?.();
      } else {
        const text = await navigator.clipboard.readText();
        if (text) {
          let parsed: any[] | null = null;
          try {
            parsed = await editor.tryParseMarkdownToBlocks(text);
          } catch {}
          if (parsed && parsed.length > 0) {
            editor.insertBlocks(parsed, block.id, 'after');
          } else {
            editor.insertBlocks(
              [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }],
              block.id,
              'after'
            );
          }
          onContentChange?.();
        }
      }
      finishAction();
    } catch (err) {
      console.error('Failed to paste below block:', err);
      finishAction();
    }
  };

  const handleDuplicate = () => {
    try {
      const blockCopy = JSON.parse(JSON.stringify(block));
      delete blockCopy.id;
      editor.insertBlocks([blockCopy], block.id, 'after');
      finishAction();
    } catch (err) {
      console.error(err);
    }
  };

  const handleDelete = () => {
    try {
      editor.removeBlocks([block]);
      finishAction();
    } catch (err) {
      console.error(err);
    }
  };

  const handleCopyLink = () => {
    const link = `${window.location.origin}${window.location.pathname}#${block.id}`;
    navigator.clipboard.writeText(link);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
    finishAction();
  };

  const handleSetColor = (color: string, isBg: boolean) => {
    try {
      if (isBg) {
        editor.updateBlock(block, { props: { ...block.props, backgroundColor: color } });
      } else {
        editor.updateBlock(block, { props: { ...block.props, textColor: color } });
      }
      finishAction();
    } catch (err) {
      console.error(err);
    }
  };

  const colorOptions = [
    { label: 'Default', value: 'default', textColor: '#0f172a', bgColor: 'transparent' },
    { label: 'Gray', value: 'gray', textColor: '#64748b', bgColor: '#f1f5f9' },
    { label: 'Brown', value: 'brown', textColor: '#78350f', bgColor: '#fef3c7' },
    { label: 'Orange', value: 'orange', textColor: '#ea580c', bgColor: '#fff7ed' },
    { label: 'Yellow', value: 'yellow', textColor: '#ca8a04', bgColor: '#fefce8' },
    { label: 'Green', value: 'green', textColor: '#16a34a', bgColor: '#f0fdf4' },
    { label: 'Blue', value: 'blue', textColor: '#2563eb', bgColor: '#eff6ff' },
    { label: 'Purple', value: 'purple', textColor: '#9333ea', bgColor: '#faf5ff' },
    { label: 'Pink', value: 'pink', textColor: '#db2777', bgColor: '#fdf2f8' },
    { label: 'Red', value: 'red', textColor: '#dc2626', bgColor: '#fef2f2' },
  ];

  const formattedDate = pageUpdatedAt
    ? new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(pageUpdatedAt))
    : null;

  // Flyout hover helpers — small delay prevents dismissal while moving mouse diagonally
  const openFlyoutMenu = (name: 'turnInto' | 'color') => {
    freezeMenu?.();
    if (flyoutTimeoutRef.current) clearTimeout(flyoutTimeoutRef.current);
    setOpenFlyout(name);
  };

  const scheduleFlyoutClose = () => {
    flyoutTimeoutRef.current = setTimeout(() => setOpenFlyout(null), 120);
  };

  const cancelFlyoutClose = () => {
    if (flyoutTimeoutRef.current) clearTimeout(flyoutTimeoutRef.current);
  };

  return (
    <div className="bg-white text-neutral-900 shadow-2xl rounded w-64 text-xs font-sans p-1.5 z-50 select-none">
      {/* Search Bar */}
      <div className="relative mb-1.5 px-1 pt-0.5">
        <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-neutral-50 border border-neutral-200 focus-within:border-neutral-400 focus-within:bg-white transition-colors">
          <Search className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
          <input
            type="text"
            placeholder="Search actions..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full bg-transparent text-xs text-neutral-900 placeholder-neutral-400 focus:outline-none"
          />
        </div>
      </div>

      {/* Menu items */}
      <div className="flex flex-col gap-0.5">
        <div className="px-2 py-1 text-[10px] uppercase tracking-wider font-semibold text-neutral-400">
          Text &amp; Actions
        </div>

        {/* ── Turn into (flyout trigger) ── */}
        <div
          className="relative"
          onMouseEnter={() => openFlyoutMenu('turnInto')}
          onMouseLeave={scheduleFlyoutClose}
        >
          <button
            type="button"
            className={`flex items-center justify-between w-full px-2 py-1.5 rounded-lg transition-colors cursor-pointer group ${openFlyout === 'turnInto' ? 'bg-neutral-100 text-neutral-950' : 'hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950'}`}
          >
            <div className="flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
              <span>Turn into</span>
            </div>
            <div className="flex items-center gap-1 text-[11px] text-neutral-400 group-hover:text-neutral-600">
              <span>{currentTypeLabel}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </div>
          </button>

          {/* Turn Into flyout submenu */}
          {openFlyout === 'turnInto' && (
            <FlyoutSubmenu
              className="w-52"
              onMouseEnter={cancelFlyoutClose}
              onMouseLeave={scheduleFlyoutClose}
            >
              <div className="px-2 py-1 text-[10px] uppercase tracking-wider font-semibold text-neutral-400 mb-0.5">
                Turn Into
              </div>
              <div className="flex flex-col gap-0.5">
                {filteredTurnInto.map((opt) => {
                  const IconComponent = opt.icon;
                  const isSelected =
                    block?.type === opt.type &&
                    (!opt.level || block?.props?.level === opt.level);
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      onClick={() => handleTurnInto(opt)}
                      className={`flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950 transition-colors cursor-pointer group ${isSelected ? 'bg-blue-50' : ''}`}
                    >
                      <div className="flex items-center gap-2">
                        <IconComponent className={`w-3.5 h-3.5 ${isSelected ? 'text-blue-600' : 'text-neutral-500 group-hover:text-neutral-900'}`} />
                        <span className={isSelected ? 'text-blue-700 font-medium' : ''}>{opt.label}</span>
                      </div>
                      {isSelected && <Check className="w-3.5 h-3.5 text-blue-600" />}
                    </button>
                  );
                })}
              </div>
            </FlyoutSubmenu>
          )}
        </div>

        {/* ── Color (flyout trigger) ── */}
        <div
          className="relative"
          onMouseEnter={() => openFlyoutMenu('color')}
          onMouseLeave={scheduleFlyoutClose}
        >
          <button
            type="button"
            className={`flex items-center justify-between w-full px-2 py-1.5 rounded-lg transition-colors cursor-pointer group ${openFlyout === 'color' ? 'bg-neutral-100 text-neutral-950' : 'hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950'}`}
          >
            <div className="flex items-center gap-2">
              <Palette className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
              <span>Color</span>
            </div>
            <ChevronRight className="w-3.5 h-3.5 text-neutral-400 group-hover:text-neutral-600" />
          </button>

          {/* Color flyout submenu */}
          {openFlyout === 'color' && (
            <FlyoutSubmenu
              className="w-52"
              onMouseEnter={cancelFlyoutClose}
              onMouseLeave={scheduleFlyoutClose}
            >
              <div className="px-2 py-1 text-[10px] uppercase tracking-wider font-semibold text-neutral-400 mb-0.5">
                Text Color
              </div>
              <div className="flex flex-col gap-0.5">
                {colorOptions.map((c) => (
                  <button
                    key={`text-${c.label}`}
                    type="button"
                    onClick={() => handleSetColor(c.value, false)}
                    className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-neutral-100 transition-colors cursor-pointer text-left w-full"
                  >
                    <span
                      className="w-5 h-5 rounded flex items-center justify-center text-[13px] font-bold leading-none shrink-0"
                      style={{ color: c.textColor, backgroundColor: c.value === 'default' ? '#f1f5f9' : c.bgColor, border: '1px solid rgba(0,0,0,0.07)' }}
                    >
                      A
                    </span>
                    <span className="text-xs text-neutral-700">{c.label}</span>
                  </button>
                ))}
              </div>

              <div className="my-1 border-t border-neutral-100" />

              <div className="px-2 py-1 text-[10px] uppercase tracking-wider font-semibold text-neutral-400 mb-0.5">
                Background
              </div>
              <div className="flex flex-col gap-0.5">
                {colorOptions.map((c) => (
                  <button
                    key={`bg-${c.label}`}
                    type="button"
                    onClick={() => handleSetColor(c.value, true)}
                    className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-neutral-100 transition-colors cursor-pointer text-left w-full"
                  >
                    <span
                      className="w-5 h-5 rounded flex items-center justify-center text-[13px] font-bold leading-none shrink-0"
                      style={{
                        backgroundColor: c.value === 'default' ? '#ffffff' : c.bgColor,
                        color: c.textColor,
                        border: c.value === 'default' ? '1px solid #e2e8f0' : `1px solid ${c.bgColor}`,
                      }}
                    >
                      A
                    </span>
                    <span className="text-xs text-neutral-700">{c.label} background</span>
                  </button>
                ))}
              </div>
            </FlyoutSubmenu>
          )}
        </div>

        <div className="my-1 border-t border-neutral-100" />

        {/* Mention page */}
        <button
          type="button"
          onClick={() => {
            finishAction();
            onOpenMentionModal?.();
          }}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-amber-50 text-neutral-800 hover:text-amber-900 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <AtSign className="w-3.5 h-3.5 text-neutral-500 group-hover:text-amber-700" />
            <span>Mention page...</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-amber-700 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">@</kbd>
        </button>

        {/* Media (Upload, Link, Unsplash, GIPHY) */}
        <button
          type="button"
          onClick={() => {
            finishAction();
            onOpenMediaPicker?.('upload');
          }}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-blue-50 text-neutral-800 hover:text-blue-900 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <ImageIcon className="w-3.5 h-3.5 text-neutral-500 group-hover:text-blue-700" />
            <span>Upload or embed media...</span>
          </div>
          <span className="text-[10px] font-medium text-stone-400 group-hover:text-blue-700">Media</span>
        </button>

        {/* Copy block */}
        <button
          type="button"
          onClick={handleCopyBlock}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <Copy className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
            <span>{copiedBlock ? 'Block copied!' : 'Copy block'}</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-neutral-600 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">⌘C</kbd>
        </button>

        {/* Cut block */}
        <button
          type="button"
          onClick={handleCutBlock}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <Scissors className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
            <span>Cut block</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-neutral-600 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">⌘X</kbd>
        </button>

        {/* Paste below */}
        <button
          type="button"
          onClick={handlePasteBelow}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <ClipboardPaste className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
            <span>Paste below</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-neutral-600 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">⌘V</kbd>
        </button>

        {/* Duplicate */}
        <button
          type="button"
          onClick={handleDuplicate}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <Copy className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
            <span>Duplicate</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-neutral-600 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">⌘D</kbd>
        </button>

        {/* Copy link to block */}
        <button
          type="button"
          onClick={handleCopyLink}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <Link className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
            <span>{copiedLink ? 'Link copied!' : 'Copy link to block'}</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-neutral-600 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">⌘^L</kbd>
        </button>

        {/* Delete */}
        <button
          type="button"
          onClick={handleDelete}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-red-50 text-neutral-800 hover:text-red-700 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <Trash2 className="w-3.5 h-3.5 text-neutral-500 group-hover:text-red-600" />
            <span>Delete</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-red-600 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">Del</kbd>
        </button>

        <div className="my-1 border-t border-neutral-100" />

        {/* Comment */}
        {/* <button
          type="button"
          onClick={() => alert('Comment feature opened')}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-neutral-100 text-neutral-800 hover:text-neutral-950 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <MessageSquare className="w-3.5 h-3.5 text-neutral-500 group-hover:text-neutral-900" />
            <span>Comment</span>
          </div>
          <kbd className="text-[10px] font-mono text-neutral-400 group-hover:text-neutral-600 bg-neutral-100 px-1 py-0.5 rounded border border-neutral-200">⌘⇧M</kbd>
        </button> */}

        {/* Ask AI */}
        {/* <button
          type="button"
          onClick={() => alert('Ask AI Assistant triggered')}
          onMouseEnter={() => setOpenFlyout(null)}
          className="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-purple-50 text-purple-700 hover:text-purple-900 transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2">
            <Sparkles className="w-3.5 h-3.5 text-purple-500 group-hover:text-purple-700" />
            <span>Ask AI</span>
          </div>
          <kbd className="text-[10px] font-mono text-purple-500 group-hover:text-purple-700 bg-purple-100/60 px-1 py-0.5 rounded border border-purple-200">⌘J</kbd>
        </button> */}
      </div>

      {/* Footer */}
      <div className="mt-1.5 pt-2 border-t border-neutral-100 px-2 pb-0.5 text-[10px] text-neutral-400 flex flex-col gap-0.5 font-mono">
        <div>Last edited{userName ? ` by ${userName}` : ''}{formattedDate ? ` · ${formattedDate}` : ''}</div>
        <div>{stats.words} words, {stats.chars} characters</div>
      </div>
    </div>
  );
};


function isDescendant(parent: any, childId: string): boolean {
  if (!parent || !Array.isArray(parent.children)) return false;
  for (const child of parent.children) {
    if (child.id === childId) return true;
    if (isDescendant(child, childId)) return true;
  }
  return false;
}

function getOrCreateDropIndicator(): HTMLElement {
  let indicatorEl = document.getElementById('bn-custom-drop-indicator');
  if (!indicatorEl) {
    indicatorEl = document.createElement('div');
    indicatorEl.id = 'bn-custom-drop-indicator';
    indicatorEl.style.position = 'fixed';
    indicatorEl.style.pointerEvents = 'none';
    indicatorEl.style.zIndex = '99999';
    indicatorEl.style.height = '2px';
    indicatorEl.style.backgroundColor = '#2563eb';
    indicatorEl.style.borderRadius = '2px';
    indicatorEl.style.display = 'none';
    indicatorEl.style.boxShadow = '0 0 4px rgba(37, 99, 235, 0.4)';

    const dot = document.createElement('div');
    dot.className = 'bn-drop-dot';
    dot.style.position = 'absolute';
    dot.style.left = '-3px';
    dot.style.top = '-2.5px';
    dot.style.width = '7px';
    dot.style.height = '7px';
    dot.style.borderRadius = '50%';
    dot.style.backgroundColor = '#2563eb';
    indicatorEl.appendChild(dot);

    document.body.appendChild(indicatorEl);
  }
  return indicatorEl;
}

function removeDropIndicator() {
  const indicatorEl = document.getElementById('bn-custom-drop-indicator');
  if (indicatorEl) {
    indicatorEl.style.display = 'none';
  }
}

function getDropTarget(
  editor: any,
  clientX: number,
  clientY: number,
  draggedId?: string
) {
  const editorEl = editor?.prosemirrorView?.dom;
  if (!editorEl) return null;

  const blockEls = Array.from(
    editorEl.querySelectorAll('.bn-block-outer[data-id]')
  ) as HTMLElement[];

  if (blockEls.length === 0) return null;

  let targetEl: HTMLElement | null = null;
  let placement: 'before' | 'after' = 'after';

  const firstRect = blockEls[0].getBoundingClientRect();
  const lastRect = blockEls[blockEls.length - 1].getBoundingClientRect();

  if (clientY < firstRect.top + 4) {
    targetEl = blockEls[0];
    placement = 'before';
  } else if (clientY > lastRect.bottom - 4) {
    targetEl = blockEls[blockEls.length - 1];
    placement = 'after';
  } else {
    for (const el of blockEls) {
      const rect = el.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        targetEl = el;
        const midY = rect.top + rect.height / 2;
        placement = clientY < midY ? 'before' : 'after';
        break;
      }
    }

    if (!targetEl) {
      let minDistance = Infinity;
      for (const el of blockEls) {
        const rect = el.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        const dist = Math.abs(clientY - midY);
        if (dist < minDistance) {
          minDistance = dist;
          targetEl = el;
          placement = clientY < midY ? 'before' : 'after';
        }
      }
    }
  }

  if (!targetEl) return null;

  const targetId = targetEl.getAttribute('data-id');
  if (!targetId) return null;

  const targetRect = targetEl.getBoundingClientRect();
  const contentEl = (targetEl.querySelector('.bn-block-content') || targetEl) as HTMLElement;
  const contentRect = contentEl.getBoundingClientRect();

  // Nesting: requires clientX to be substantially indented (> 48px to the right of content start)
  // and placed after the block.
  const isIndented = clientX > contentRect.left + 48;
  const canNest = isIndented && placement === 'after' && targetId !== draggedId;

  return {
    targetEl,
    targetId,
    targetRect,
    contentRect,
    placement,
    nest: canNest,
  };
}

function updateDropIndicator(
  editor: any,
  clientX: number,
  clientY: number,
  draggedId?: string
) {
  const dropTarget = getDropTarget(editor, clientX, clientY, draggedId);
  if (!dropTarget || dropTarget.targetId === draggedId) {
    removeDropIndicator();
    return;
  }

  const { targetRect, contentRect, placement, nest } = dropTarget;
  const indicator = getOrCreateDropIndicator();
  const y = placement === 'before' ? targetRect.top : targetRect.bottom;
  const x = nest ? contentRect.left + 24 : contentRect.left;
  const width = Math.max(targetRect.right - x, 120);

  indicator.style.display = 'block';
  indicator.style.top = `${y - 1}px`;
  indicator.style.left = `${x}px`;
  indicator.style.width = `${width}px`;
}

interface CustomFileReplaceButtonProps {
  onReplaceBlock: (blockId: string, pos?: { top: number; left: number }) => void;
}

const CustomFileReplaceButton: React.FC<CustomFileReplaceButtonProps> = ({ onReplaceBlock }) => {
  const dict = useDictionary();
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor();
  const selectedBlocks = useSelectedBlocks(editor);

  const block = selectedBlocks.length === 1 ? selectedBlocks[0] : undefined;

  if (
    block === undefined ||
    !checkBlockIsFileBlock(block as any, editor as any) ||
    !editor.isEditable
  ) {
    return null;
  }

  const tooltip =
    (dict.formatting_toolbar.file_replace.tooltip as Record<string, string>)[block.type] ||
    dict.formatting_toolbar.file_replace.tooltip['file'];

  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      onClick={(e) => {
        const targetEl = (e as any)?.currentTarget as HTMLElement | null;
        const rect = targetEl?.getBoundingClientRect?.();
        const pos = rect
          ? {
              top: Math.max(16, rect.bottom + 8),
              left: Math.max(16, rect.left),
            }
          : undefined;
        editor.formattingToolbar.closeMenu();
        onReplaceBlock(block.id, pos);
      }}
      mainTooltip={tooltip}
      label={tooltip}
      icon={<ImageIcon className="w-3.5 h-3.5" />}
    />
  );
};

export const BlockEditorInner: React.FC<BlockEditorInnerProps> = ({ page, readOnly = false }) => {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const setSaveStatus = useStatusStore((s) => s.setSaveStatus);
  const setActivePageId = useNavigationStore((s) => s.setActivePageId);
  const [isMentionModalOpen, setIsMentionModalOpen] = useState(false);
  const [mentionSearchQuery, setMentionSearchQuery] = useState('');
  const [mentionSelectedIndex, setMentionSelectedIndex] = useState(0);
  const [tooltipPosition, setTooltipPosition] = useState<{ top: number; left: number } | null>(null);

  const { isDark } = useTheme();

  const [isMediaPickerOpen, setIsMediaPickerOpen] = useState(false);
  const [mediaPickerInitialTab, setMediaPickerInitialTab] = useState<'upload' | 'link' | 'unsplash' | 'giphy'>('upload');
  const [mediaPickerPosition, setMediaPickerPosition] = useState<{ top: number; left: number } | null>(null);
  const replacingMediaBlockIdRef = useRef<string | null>(null);

  // Find and replace states
  const [isFindOpen, setIsFindOpen] = useState(false);
  const [findMode, setFindMode] = useState<'find' | 'replace'>('find');
  const [findInitialQuery, setFindInitialQuery] = useState('');

  const getCursorPos = () => {
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (rect && rect.top > 0) {
          return { top: isMobile ? rect.bottom + 14 : rect.bottom + 6, left: Math.max(16, rect.left) };
        }
      }
    } catch { }
    return { top: isMobile ? 220 : 180, left: 320 };
  };

  const handleOpenMediaPicker = useCallback(
    (
      tab: 'upload' | 'link' | 'unsplash' | 'giphy' = 'upload',
      pos?: { top: number; left: number },
      replaceBlockId?: string | null
    ) => {
      replacingMediaBlockIdRef.current = replaceBlockId ?? null;
      setMediaPickerInitialTab(tab);
      setMediaPickerPosition(pos || getCursorPos());
      setIsMediaPickerOpen(true);
    },
    []
  );

  const checkMentionTrigger = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode) {
      return;
    }

    const textNode =
      sel.anchorNode.nodeType === Node.TEXT_NODE
        ? sel.anchorNode
        : sel.anchorNode.lastChild?.nodeType === Node.TEXT_NODE
          ? sel.anchorNode.lastChild
          : null;

    if (!textNode || !textNode.textContent) {
      return;
    }

    const text = textNode.textContent;
    const offset = sel.anchorOffset;
    const textBefore = text.slice(0, offset);

    const atIdx = textBefore.lastIndexOf('@');
    if (atIdx === -1) {
      setIsMentionModalOpen(false);
      return;
    }

    const query = textBefore.slice(atIdx + 1);
    if (/\s/.test(query)) {
      setIsMentionModalOpen(false);
      return;
    }

    let rect: DOMRect | null = null;
    try {
      const range = document.createRange();
      range.setStart(textNode, atIdx);
      range.setEnd(textNode, offset);
      rect = range.getBoundingClientRect();
    } catch { }

    const top = rect && rect.bottom > 0 ? (isMobile ? rect.bottom + 14 : rect.bottom + 6) : 200;
    const left = rect && rect.left > 0 ? Math.max(16, rect.left) : 300;

    setTooltipPosition({ top, left });
    setMentionSearchQuery(query);
    setMentionSelectedIndex(0);
    setIsMentionModalOpen(true);
  }, []);
  const queryClient = useQueryClient();
  const draggedBlockRef = useRef<any>(null);

  const { data: session } = useQuery({
    queryKey: ['session'],
    queryFn: () => getSession(),
    staleTime: 5 * 60 * 1000,
  });
  const userName = session?.name ?? session?.email ?? null;

  const collab = useCollaboration(page.id, userName, session?.email);

  const initialContent = useMemo(() => {
    try {
      const draft = getOfflineDraft(page.id, page.updatedAt);
      if (draft?.content && !isBlocksArrayEmpty(draft.content)) return draft.content;

      if (typeof page.content === 'string') {
        const parsed = JSON.parse(page.content);
        if (Array.isArray(parsed) && !isBlocksArrayEmpty(parsed)) return parsed;
      }
      if (Array.isArray(page.content) && !isBlocksArrayEmpty(page.content)) return page.content;
    } catch (e) {
      console.error('Failed to parse page content JSON', e);
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  const editorOptions = useMemo(() => {
    const opts: any = {
      initialContent: initialContent && initialContent.length > 0 ? initialContent : undefined,
      _tiptapOptions: {
        editorProps: {
          transformPastedHTML: sanitizeBlockNotePastedHTML,
          clipboardTextParser: parseClipboardTextForEmptyListItem,
        },
      },
    };
    if (collab) {
      opts.collaboration = {
        provider: collab.provider,
        fragment: collab.fragment,
        user: collab.user,
        showCursorLabels: collab.showCursorLabels,
      };
    }
    return opts;
  }, [initialContent, collab]);

  const editor = useCreateBlockNote(editorOptions, [page.id, collab?.doc, collab?.provider]);

  // Redirect BlockNote's built-in file panel (e.g. clicking an empty "Add image" block) to MediaPickerModal
  useEffect(() => {
    if (!editor || readOnly || !editor.filePanel) return;
    return editor.filePanel.onUpdate((state) => {
      if (state.show && state.block?.id) {
        const rect = state.referencePos;
        const pos = rect
          ? {
              top: Math.max(16, rect.bottom + 8),
              left: Math.max(16, rect.left),
            }
          : undefined;
        editor.filePanel?.closeMenu();
        handleOpenMediaPicker('upload', pos, state.block.id);
      }
    });
  }, [editor, readOnly, handleOpenMediaPicker]);

  const getSlashMenuItems = useCallback(
    async (query: string) => {
      const defaultItems = getDefaultReactSlashMenuItems(editor);

      const customMediaItems: any[] = [
        {
          title: 'Image',
          subtext: 'Upload or embed an image, Unsplash photo, or GIF',
          aliases: ['image', 'img', 'photo', 'picture', 'upload'],
          group: 'Media',
          icon: <ImageIcon className="w-4 h-4 text-blue-500" />,
          onItemClick: () => {
            window.dispatchEvent(
              new CustomEvent('open-media-picker', {
                detail: { tab: 'upload' },
              })
            );
          },
        },
        {
          title: 'Video',
          subtext: 'Upload or embed a video file',
          aliases: ['video', 'mp4', 'movie', 'clip'],
          group: 'Media',
          icon: <VideoIcon className="w-4 h-4 text-purple-500" />,
          onItemClick: () => {
            window.dispatchEvent(
              new CustomEvent('open-media-picker', {
                detail: { tab: 'link' },
              })
            );
          },
        },
        {
          title: 'File',
          subtext: 'Upload any file or document',
          aliases: ['file', 'pdf', 'doc', 'attachment', 'upload'],
          group: 'Media',
          icon: <FileTextIcon className="w-4 h-4 text-amber-500" />,
          onItemClick: () => {
            window.dispatchEvent(
              new CustomEvent('open-media-picker', {
                detail: { tab: 'upload' },
              })
            );
          },
        },
        {
          title: 'Unsplash',
          subtext: 'Search and insert high-res photos from Unsplash',
          aliases: ['unsplash', 'photo', 'picture', 'stock', 'gallery'],
          group: 'Media',
          icon: <CameraIcon className="w-4 h-4 text-emerald-500" />,
          onItemClick: () => {
            window.dispatchEvent(
              new CustomEvent('open-media-picker', {
                detail: { tab: 'unsplash' },
              })
            );
          },
        },
        {
          title: 'GIPHY',
          subtext: 'Search and insert animated GIFs from GIPHY',
          aliases: ['giphy', 'gif', 'animation', 'sticker', 'meme'],
          group: 'Media',
          icon: <SparklesIcon className="w-4 h-4 text-amber-400" />,
          onItemClick: () => {
            window.dispatchEvent(
              new CustomEvent('open-media-picker', {
                detail: { tab: 'giphy' },
              })
            );
          },
        },
      ];

      const customDatabaseItems: any[] = [
        {
          title: 'Database Table',
          subtext: 'Create a full interactive database with table, board, and form views',
          aliases: ['database', 'db', 'table', 'grid', 'data'],
          group: 'Databases & Forms',
          icon: <TableIcon className="w-4 h-4 text-blue-500" />,
          onItemClick: async () => {
            if (!page.workspaceId) return;
            const newDb = await createDatabase({
              data: {
                workspaceId: page.workspaceId,
                pageId: page.id,
                title: `${page.title || 'Page'} Database`,
              },
            });
            navigate({ to: '/dashboard/db/$databaseId', params: { databaseId: newDb.database.id } });
          },
        },
        {
          title: 'Kanban Board',
          subtext: 'Create a Kanban board view grouped by status or custom tags',
          aliases: ['board', 'kanban', 'cards', 'status', 'project'],
          group: 'Databases & Forms',
          icon: <KanbanIcon className="w-4 h-4 text-purple-500" />,
          onItemClick: async () => {
            if (!page.workspaceId) return;
            const newDb = await createDatabase({
              data: {
                workspaceId: page.workspaceId,
                pageId: page.id,
                title: `${page.title || 'Page'} Board`,
              },
            });
            navigate({ to: '/dashboard/db/$databaseId', params: { databaseId: newDb.database.id } });
          },
        },
        {
          title: 'Database Form',
          subtext: 'Create a shareable public form to collect submissions into database',
          aliases: ['form', 'survey', 'submit', 'response', 'feedback'],
          group: 'Databases & Forms',
          icon: <FileTextIcon className="w-4 h-4 text-emerald-500" />,
          onItemClick: async () => {
            if (!page.workspaceId) return;
            const newDb = await createDatabase({
              data: {
                workspaceId: page.workspaceId,
                pageId: page.id,
                title: `${page.title || 'Page'} Form Database`,
              },
            });
            navigate({ to: '/dashboard/db/$databaseId', params: { databaseId: newDb.database.id } });
          },
        },
      ];

      const filteredDefaults = defaultItems.filter(
        (item) => !['Image', 'Video', 'File', 'Audio'].includes(item.title)
      );

      return filterSuggestionItems([...filteredDefaults, ...customMediaItems, ...customDatabaseItems], query);
    },
    [editor]
  );

  const editorRef = useRef(editor);
  const pageIdRef = useRef(page.id);
  const hasUserEditedRef = useRef<boolean>(false);
  const isSyncingRemoteRef = useRef<boolean>(false);
  const lastSyncedHashRef = useRef<string>(initialContent ? canonicalJson(initialContent) : '');
  const lastAppliedUpdatedAtRef = useRef<string | null>(
    page.updatedAt ? new Date(page.updatedAt).toISOString() : null
  );

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstEditTimeRef = useRef<number | null>(null);

  // Checklist auto-sorting refs & state tracking
  const prevCheckedMapRef = useRef<Map<string, boolean>>(new Map());
  const isAutoSortingChecklistRef = useRef<boolean>(false);
  const isPointerDownRef = useRef<boolean>(false);
  const isPaintingRef = useRef<boolean>(false);

  const performServerSync = useCallback(
    async (targetPageId?: string) => {
      const activePageId = targetPageId || pageIdRef.current;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (maxWaitTimerRef.current) {
        clearTimeout(maxWaitTimerRef.current);
        maxWaitTimerRef.current = null;
      }
      firstEditTimeRef.current = null;

      try {
        const currentBlocks = editorRef.current?.document;
        if (!currentBlocks) return;

        const currentJson = canonicalJson(currentBlocks);

        // Point 2: Server Diffing / Hash Check
        // Skip network HTTP call if document content JSON is identical to last synced server state
        if (currentJson === lastSyncedHashRef.current) {
          hasUserEditedRef.current = false;
          setSaveStatus('saved');
          return;
        }

        // Anti-Wipe Protection:
        // Never overwrite existing DB content if current document is empty while initial content was non-empty.
        if (initialContent && !isBlocksArrayEmpty(initialContent) && isBlocksArrayEmpty(currentBlocks)) {
          console.warn('[Anti-Wipe Guard] Blocked server sync: editor document is blank while initial content was non-empty.');
          setSaveStatus('idle');
          return;
        }

        const plainText = extractPlainTextFromBlocks(currentBlocks);

        if (typeof window !== 'undefined' && !navigator.onLine) {
          setSaveStatus('offline');
          return;
        }

        const res = await updatePageContent({
          data: {
            pageId: activePageId,
            content: currentBlocks,
            contentText: plainText,
          },
        }).catch(() => null);

        if (!res) {
          setSaveStatus('offline');
          return;
        }

        // Synced successfully on server - update last synced hash, TanStack Query cache & clear local draft
        if (res?.updatedAt) {
          lastAppliedUpdatedAtRef.current = new Date(res.updatedAt).toISOString();
        }
        lastSyncedHashRef.current = currentJson;
        queryClient.setQueryData<Page>(['page', activePageId], (old) => {
          if (!old) return old;
          return {
            ...old,
            content: currentBlocks,
            contentText: plainText,
            updatedAt: res?.updatedAt ? new Date(res.updatedAt) : old.updatedAt,
          };
        });
        clearOfflineDraft(activePageId);

        // Only mark hasUserEdited as false if no newer keystrokes occurred while network request was in-flight
        const latestBlocks = editorRef.current?.document;
        if (latestBlocks && canonicalJson(latestBlocks) === currentJson) {
          hasUserEditedRef.current = false;
        }
        broadcastPageUpdate(activePageId, res?.updatedAt ? new Date(res.updatedAt).toISOString() : undefined);
        setSaveStatus('saved');
      } catch (err) {
        console.error('Server sync failed:', err);
        setSaveStatus('offline');
      }
    },
    [initialContent, queryClient, setSaveStatus]
  );

  // Helper to extract checklist item checked status across entire document
  const collectChecklistStates = (blocks: any[], map: Map<string, boolean>) => {
    if (!blocks || !Array.isArray(blocks)) return;
    for (const b of blocks) {
      if (b?.type === 'checkListItem' && b.id) {
        map.set(b.id, Boolean((b.props as any)?.checked));
      }
      if (b?.children && Array.isArray(b.children) && b.children.length > 0) {
        collectChecklistStates(b.children, map);
      }
    }
  };

  // Helper to sort contiguous checklist items within a list run
  const sortContiguousChecklists = (editorInst: any, blocks: any[], targetBlockId?: string): boolean => {
    if (!editorInst || !blocks || !Array.isArray(blocks) || blocks.length === 0) return false;

    let i = 0;
    while (i < blocks.length) {
      if (blocks[i]?.type === 'checkListItem') {
        const runStart = i;
        while (i < blocks.length && blocks[i]?.type === 'checkListItem') {
          i++;
        }
        const runEnd = i;
        const runLength = runEnd - runStart;

        // Only sort if it's a list (repeated checks with 2 or more contiguous items)
        if (runLength >= 2) {
          const runBlocks = blocks.slice(runStart, runEnd);
          const matchesTarget =
            !targetBlockId || runBlocks.some((b: any) => b.id === targetBlockId);

          if (matchesTarget) {
            // Check if any checked item is above an unchecked item in this run
            let hasCheckedBeforeUnchecked = false;
            let seenChecked = false;

            for (const b of runBlocks) {
              const isChecked = Boolean((b.props as any)?.checked);
              if (isChecked) {
                seenChecked = true;
              } else if (seenChecked) {
                hasCheckedBeforeUnchecked = true;
                break;
              }
            }

            if (hasCheckedBeforeUnchecked) {
              const unchecked = runBlocks.filter((b: any) => !b.props?.checked);
              const checked = runBlocks.filter((b: any) => Boolean(b.props?.checked));
              const sortedRun = [...unchecked, ...checked];

              try {
                editorInst.replaceBlocks(runBlocks, sortedRun);
                return true;
              } catch (err) {
                console.error('Error auto-sorting checklist run:', err);
              }
            }
          }
        }
      } else {
        if (blocks[i]?.children && Array.isArray(blocks[i].children) && blocks[i].children.length > 0) {
          if (sortContiguousChecklists(editorInst, blocks[i].children, targetBlockId)) {
            return true;
          }
        }
        i++;
      }
    }
    return false;
  };

  // Point 1 & 3: Local-First Instant Writes + True Debounce (800ms pause) + Max-Wait Cap (4s)
  const handleContentChange = useCallback(() => {
    if (isSyncingRemoteRef.current) return;
    const currentBlocks = editorRef.current?.document;
    if (!currentBlocks) return;

    // Auto-sort checklist run when checked state toggles in a contiguous checklist (only when not interacting)
    if (!isAutoSortingChecklistRef.current && !isPointerDownRef.current && !isPaintingRef.current) {
      const currentCheckedMap = new Map<string, boolean>();
      collectChecklistStates(currentBlocks, currentCheckedMap);

      let changedBlockId: string | undefined;
      for (const [id, checked] of currentCheckedMap.entries()) {
        if (prevCheckedMapRef.current.has(id) && prevCheckedMapRef.current.get(id) !== checked) {
          changedBlockId = id;
          break;
        }
      }
      prevCheckedMapRef.current = currentCheckedMap;

      if (changedBlockId && editorRef.current) {
        isAutoSortingChecklistRef.current = true;
        sortContiguousChecklists(editorRef.current, editorRef.current.document, changedBlockId);
        setTimeout(() => {
          isAutoSortingChecklistRef.current = false;
        }, 120);
      }
    } else {
      // Keep map synced during pointer interactions to prevent stale sorts later
      const currentCheckedMap = new Map<string, boolean>();
      collectChecklistStates(currentBlocks, currentCheckedMap);
      prevCheckedMapRef.current = currentCheckedMap;
    }

    // Guard against blank blocks when initial content exists
    if (initialContent && !isBlocksArrayEmpty(initialContent) && isBlocksArrayEmpty(currentBlocks)) {
      console.warn('Blocked handleContentChange: current blocks are empty while initial content is non-empty.');
      return;
    }

    const activePageId = page.id;
    const plainText = extractPlainTextFromBlocks(currentBlocks);

    // Point 3: Instant Local Write
    // Save to local storage instantly & update UI status immediately (0ms perceived latency)
    saveOfflineDraft(activePageId, currentBlocks, plainText);
    hasUserEditedRef.current = true;
    setSaveStatus('saved');

    // Point 1: Track first edit time for Max-Wait Cap (4000ms)
    if (!firstEditTimeRef.current) {
      firstEditTimeRef.current = Date.now();
    }

    const elapsed = Date.now() - firstEditTimeRef.current;

    // If continuous fast typing exceeds 5s max-wait, force a snapshot server sync!
    if (elapsed >= 5000) {
      performServerSync(activePageId);
      return;
    }

    // Reset 1500ms silence debounce timer on every keystroke
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    debounceTimerRef.current = setTimeout(() => {
      performServerSync(activePageId);
    }, 1500);

    // Schedule max-wait cap fallback timer if not already running
    if (!maxWaitTimerRef.current) {
      const remainingMaxWait = Math.max(100, 5000 - elapsed);
      maxWaitTimerRef.current = setTimeout(() => {
        performServerSync(activePageId);
      }, remainingMaxWait);
    }
  }, [initialContent, page.id, performServerSync, setSaveStatus]);

  // Keep editorRef and pageIdRef continuously updated for async sync callbacks
  useEffect(() => {
    editorRef.current = editor;
    pageIdRef.current = page.id;
  }, [editor, page.id]);

  // Point 3: Immediate Server Sync on Page Switch or Component Unmount
  useEffect(() => {
    const activePageId = page.id;
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      if (maxWaitTimerRef.current) clearTimeout(maxWaitTimerRef.current);

      if (hasUserEditedRef.current) {
        performServerSync(activePageId);
      }
      hasUserEditedRef.current = false;
      lastSyncedHashRef.current = initialContent ? JSON.stringify(initialContent) : '';
    };
  }, [page.id, initialContent, performServerSync]);

  // Point 3: Immediate Server Sync on Tab-Hide, Blur, or Navigation-Away
  useEffect(() => {
    const handleVisibilityOrBlur = () => {
      if ((document.visibilityState === 'hidden' || !document.hasFocus()) && hasUserEditedRef.current) {
        performServerSync(page.id);
      }
    };

    window.addEventListener('visibilitychange', handleVisibilityOrBlur);
    window.addEventListener('blur', handleVisibilityOrBlur);
    window.addEventListener('beforeunload', handleVisibilityOrBlur);

    return () => {
      window.removeEventListener('visibilitychange', handleVisibilityOrBlur);
      window.removeEventListener('blur', handleVisibilityOrBlur);
      window.removeEventListener('beforeunload', handleVisibilityOrBlur);
    };
  }, [page.id, performServerSync]);

  // Handle Undo / Redo window events and broadcast history availability state
  useEffect(() => {
    if (!editor) return;

    const emitHistoryState = () => {
      try {
        const canUndo = !!(editor._tiptapEditor as any)?.can().undo();
        const canRedo = !!(editor._tiptapEditor as any)?.can().redo();
        window.dispatchEvent(new CustomEvent('editor-history-state', { detail: { canUndo, canRedo } }));
      } catch { }
    };

    const handleUndo = () => {
      if (readOnly) return;
      try {
        const tt = editor._tiptapEditor as any;
        if (tt?.can().undo()) {
          tt.commands.undo();
          try {
            editor.focus();
          } catch { }
          emitHistoryState();
        }
      } catch (err) {
        console.error('Error executing undo:', err);
      }
    };

    const handleRedo = () => {
      if (readOnly) return;
      try {
        const tt = editor._tiptapEditor as any;
        if (tt?.can().redo()) {
          tt.commands.redo();
          try {
            editor.focus();
          } catch { }
          emitHistoryState();
        }
      } catch (err) {
        console.error('Error executing redo:', err);
      }
    };

    // Global keyboard shortcuts for Undo / Redo when the cursor is NOT focused in the block editor
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (readOnly) return;

      const isMod = e.metaKey || e.ctrlKey;
      if (!isMod || e.altKey) return;

      const key = e.key.toLowerCase();
      const isUndo = key === 'z' && !e.shiftKey;
      const isRedo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey);

      if (!isUndo && !isRedo) return;

      const activeEl = document.activeElement;

      // 1. If focused on a text input, textarea, or select, preserve native input undo/redo
      if (activeEl) {
        const tag = activeEl.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          return;
        }
        // If contentEditable element that is NOT part of the block editor
        if ((activeEl as HTMLElement).isContentEditable && !activeEl.closest('.bn-editor')) {
          return;
        }
        // If inside an open modal, dialog, or drawer, do not intercept
        if (activeEl.closest('[role="dialog"], [data-modal], .modal, dialog, aside[role="complementary"]')) {
          return;
        }
      }

      // 2. If the block editor already has focus, ProseMirror's built-in keymap handles it
      const isEditorFocused = editor.isFocused() || !!activeEl?.closest('.bn-editor');
      if (isEditorFocused) {
        return;
      }

      // 3. Block editor cursor is not focused: execute undo / redo on the editor
      if (isUndo) {
        const tt = editor._tiptapEditor as any;
        if (tt?.can().undo()) {
          e.preventDefault();
          e.stopPropagation();
          handleUndo();
        }
      } else if (isRedo) {
        const tt = editor._tiptapEditor as any;
        if (tt?.can().redo()) {
          e.preventDefault();
          e.stopPropagation();
          handleRedo();
        }
      }
    };

    window.addEventListener('editor-undo', handleUndo);
    window.addEventListener('editor-redo', handleRedo);
    window.addEventListener('keydown', handleGlobalKeyDown);

    emitHistoryState();

    let unsubUpdate: any;
    let unsubSelection: any;
    try {
      unsubUpdate = editor._tiptapEditor?.on('update', emitHistoryState);
      unsubSelection = editor._tiptapEditor?.on('selectionUpdate', emitHistoryState);
    } catch { }

    return () => {
      window.removeEventListener('editor-undo', handleUndo);
      window.removeEventListener('editor-redo', handleRedo);
      window.removeEventListener('keydown', handleGlobalKeyDown);
      try {
        if (typeof unsubUpdate === 'function') unsubUpdate();
        if (typeof unsubSelection === 'function') unsubSelection();
      } catch { }
    };
  }, [editor, readOnly]);

  // Handle Find and Replace shortcuts and events
  const handleOpenFindReplace = useCallback(
    (mode: 'find' | 'replace' = 'find') => {
      let selectedText = '';
      try {
        selectedText = editor.getSelectedText?.() || window.getSelection()?.toString() || '';
      } catch {}

      setFindMode(mode);
      if (selectedText && selectedText.trim()) {
        setFindInitialQuery(selectedText.trim());
      }
      setIsFindOpen(true);
    },
    [editor]
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Hijack Cmd+F (Find) or Cmd+H (Replace)
      const isFind = (e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F');
      const isReplace = (e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'h' || e.key === 'H');

      if (!isFind && !isReplace) return;

      const activeEl = document.activeElement;
      if (activeEl) {
        // If typing inside an input/textarea of another modal or dialog, don't hijack
        const isOtherModal = activeEl.closest('[role="dialog"], [data-modal], .modal, dialog');
        if (isOtherModal) return;
      }

      e.preventDefault();
      e.stopPropagation();
      handleOpenFindReplace(isReplace ? 'replace' : 'find');
    };

    const handleCustomOpen = (e: Event) => {
      const customEvent = e as CustomEvent<{ mode?: 'find' | 'replace' }>;
      handleOpenFindReplace(customEvent.detail?.mode || 'find');
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('open-find-replace', handleCustomOpen);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('open-find-replace', handleCustomOpen);
    };
  }, [handleOpenFindReplace]);

  // If editor document is blank and initialContent exists, seed from database content
  useEffect(() => {
    if (!editor || !initialContent || isBlocksArrayEmpty(initialContent)) return;

    const seedContentIfNeeded = () => {
      const currentDoc = editor.document;
      if (isBlocksArrayEmpty(currentDoc)) {
        try {
          isSyncingRemoteRef.current = true;
          editor.replaceBlocks(currentDoc, initialContent);
          lastSyncedHashRef.current = JSON.stringify(initialContent);
        } catch (err) {
          console.error('Error seeding initial collaborative content:', err);
        } finally {
          setTimeout(() => {
            isSyncingRemoteRef.current = false;
            hasUserEditedRef.current = false;
          }, 50);
        }
      }
    };

    seedContentIfNeeded();

    const timer1 = setTimeout(seedContentIfNeeded, 60);
    const timer2 = setTimeout(seedContentIfNeeded, 250);

    return () => {
      clearTimeout(timer1);
      clearTimeout(timer2);
    };
  }, [editor, page.id, initialContent]);

  // Reconnection auto-sync effect
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleReconnect = () => {
      if (hasOfflineDraft(page.id)) {
        performServerSync(page.id);
      }
    };

    window.addEventListener('online', handleReconnect);
    return () => window.removeEventListener('online', handleReconnect);
  }, [page.id, performServerSync]);

  const handleSelectMentionPage = useCallback(
    (item: MentionSuggestionItem) => {
      try {
        let linkText = '';
        let href = '';

        if (item.type === 'user') {
          linkText = `@${item.title}`;
          href = `mailto:${item.email || item.id}`;
        } else {
          linkText = item.icon ? `@${item.icon} ${item.title}` : `@${item.title}`;
          href = `/dashboard/p/${item.id}`;
        }

        // Consume preceding typed '@query' text from DOM selection / text node
        const sel = window.getSelection();
        if (sel && sel.anchorNode) {
          const textNode =
            sel.anchorNode.nodeType === Node.TEXT_NODE
              ? sel.anchorNode
              : sel.anchorNode.lastChild?.nodeType === Node.TEXT_NODE
                ? sel.anchorNode.lastChild
                : null;

          if (textNode && textNode.textContent) {
            const txt = textNode.textContent;
            const offset = sel.anchorOffset;
            const textBefore = txt.slice(0, offset);
            const atIdx = textBefore.lastIndexOf('@');
            if (atIdx !== -1) {
              textNode.textContent = txt.slice(0, atIdx) + txt.slice(offset);
              try {
                const range = document.createRange();
                range.setStart(textNode, atIdx);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
              } catch { }
            }
          }
        }

        const inlineLinkObj = {
          type: 'link' as const,
          href,
          content: [
            {
              type: 'text' as const,
              text: linkText,
              styles: {},
            },
          ],
        };

        const trailingSpaceObj = {
          type: 'text' as const,
          text: ' ',
          styles: {},
        };

        if (editor && typeof editor.insertInlineContent === 'function') {
          editor.insertInlineContent([inlineLinkObj, trailingSpaceObj]);
        } else if (editor) {
          const currentBlock =
            editor.getTextCursorPosition()?.block || editor.document[editor.document.length - 1];
          editor.insertBlocks(
            [
              {
                type: 'paragraph',
                content: [inlineLinkObj],
              },
            ],
            currentBlock,
            'after'
          );
        }

        setIsMentionModalOpen(false);
        hasUserEditedRef.current = true;
        handleContentChange();

      } catch (err) {
        console.error('Error inserting mention:', err);
      }
    },
    [editor, handleContentChange, queryClient]
  );

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const anchor = target.closest('a');
    if (anchor) {
      const href = anchor.getAttribute('href') || '';
      const match = href.match(/\/(?:dashboard\/p|share)\/([a-f0-9-]{36})/i);
      if (match && match[1]) {
        e.preventDefault();
        e.stopPropagation();
        const targetId = match[1];
        setActivePageId(targetId);
        navigate({ to: '/dashboard/p/$pageId', params: { pageId: targetId } });
      }
    }
  };

  // Ensure mention links are marked contentEditable="false" so browsers treat them as atomic nodes
  useEffect(() => {
    const markMentionLinksAtomic = () => {
      const links = document.querySelectorAll(
        '.bn-editor a[href*="/dashboard/p/"], .bn-editor a[href*="/share/"], .bn-editor a[href^="mailto:"]'
      );
      links.forEach((a) => {
        if (a.getAttribute('contenteditable') !== 'false') {
          a.setAttribute('contenteditable', 'false');
        }
      });
    };

    markMentionLinksAtomic();
    const timer = setInterval(markMentionLinksAtomic, 1000);
    return () => clearInterval(timer);
  }, [page.id]);

  const checkAutoLinkTrigger = useCallback((e?: KeyboardEvent) => {
    if (e && e.key !== ' ' && e.key !== 'Enter') return;
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode) return;

    const textNode =
      sel.anchorNode.nodeType === Node.TEXT_NODE
        ? sel.anchorNode
        : sel.anchorNode.lastChild?.nodeType === Node.TEXT_NODE
          ? sel.anchorNode.lastChild
          : null;

    if (!textNode || !textNode.textContent) return;

    // Do not transform if already inside a link element <a>
    if (textNode.parentElement && textNode.parentElement.closest('a')) return;

    const text = textNode.textContent;
    const offset = sel.anchorOffset;
    const textBefore = text.slice(0, offset).trimEnd();
    const words = textBefore.split(/\s+/);
    const lastWord = words[words.length - 1];

    if (!lastWord || lastWord.length < 4) return;

    const URL_PATTERN = /^(https?:\/\/[^\s]+|www\.[^\s]+\.[^\s]+|[a-zA-Z0-9-]+\.(?:com|org|net|io|co|app|dev|ai|me|edu|gov|xyz|tech|info)(?:\/[^\s]*)?)$/i;

    if (URL_PATTERN.test(lastWord)) {
      const href = lastWord.startsWith('http://') || lastWord.startsWith('https://')
        ? lastWord
        : `https://${lastWord}`;

      const idx = textBefore.lastIndexOf(lastWord);
      if (idx !== -1) {
        textNode.textContent = text.slice(0, idx) + text.slice(idx + lastWord.length);
        const inlineLinkObj = {
          type: 'link' as const,
          href,
          content: [
            {
              type: 'text' as const,
              text: lastWord,
              styles: {},
            },
          ],
        };
        const trailingSpaceObj = {
          type: 'text' as const,
          text: ' ',
          styles: {},
        };

        if (editor && typeof editor.insertInlineContent === 'function') {
          editor.insertInlineContent([inlineLinkObj, trailingSpaceObj]);
          hasUserEditedRef.current = true;
          handleContentChange();
        }
      }
    }
  }, [editor, handleContentChange]);

  // Listen for text selection changes & keyup events to check live @ mention and link autolink context
  useEffect(() => {
    const handleSelectionOrInput = (e: Event) => {
      setTimeout(() => {
        checkMentionTrigger();
        if (e instanceof KeyboardEvent && (e.key === ' ' || e.key === 'Enter')) {
          checkAutoLinkTrigger(e);
        }
      }, 10);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.key === 'Enter') {
        checkAutoLinkTrigger(e);
      }
    };

    document.addEventListener('selectionchange', handleSelectionOrInput);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionOrInput);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [checkMentionTrigger, checkAutoLinkTrigger]);

  // Handle keyboard navigation for mention popover & atomic Backspace deletion
  useEffect(() => {
    const handleKeyDownCapture = (e: KeyboardEvent) => {
      if (isMentionModalOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          e.stopPropagation();
          setMentionSelectedIndex((prev) => prev + 1);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          e.stopPropagation();
          setMentionSelectedIndex((prev) => Math.max(0, prev - 1));
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          e.stopPropagation();
          // Find matching member or page by index
          const sessionData = queryClient.getQueryData(['session']) as SessionData;
          const wsId = sessionData?.workspaceId || '';
          const workspaceUsers: WorkspaceUserItem[] = queryClient.getQueryData(['workspaceUsers']) || [];
          const tree: PageTreeNode[] = queryClient.getQueryData(['pageTree', wsId]) || [];

          const userItems: MentionSuggestionItem[] = workspaceUsers.map((u) => ({
            type: 'user',
            id: u.id,
            title: u.name || u.email.split('@')[0],
            subtitle: u.email,
            icon: u.avatarUrl,
            email: u.email,
          }));

          const pageItems: MentionSuggestionItem[] = [];
          function rec(list: any[]) {
            for (const n of list) {
              if (n.id !== page.id) {
                pageItems.push({
                  type: 'page',
                  id: n.id,
                  title: n.title || 'Untitled Page',
                  icon: n.icon,
                });
              }
              if (n.children) rec(n.children);
            }
          }
          rec(tree);

          const cleanQuery = mentionSearchQuery.toLowerCase().trim();
          const filteredUsers = userItems.filter(
            (u) => u.title.toLowerCase().includes(cleanQuery) || (u.subtitle && u.subtitle.toLowerCase().includes(cleanQuery))
          );
          const filteredPages = pageItems.filter((p) => p.title.toLowerCase().includes(cleanQuery));

          const allSuggestions = [...filteredUsers, ...filteredPages];
          const selected = allSuggestions[mentionSelectedIndex] || allSuggestions[0];
          if (selected) {
            handleSelectMentionPage(selected);
          } else {
            setIsMentionModalOpen(false);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setIsMentionModalOpen(false);
          return;
        }
      }

      if (e.key === 'Backspace' || e.key === 'Delete') {
        const sel = window.getSelection();
        if (sel && sel.anchorNode) {
          let targetEl: HTMLElement | null =
            sel.anchorNode.nodeType === Node.ELEMENT_NODE
              ? (sel.anchorNode as HTMLElement)
              : sel.anchorNode.parentElement;

          let linkEl = targetEl?.closest('a[href*="/dashboard/p/"], a[href*="/share/"], a[href^="mailto:"]');

          if (!linkEl && sel.anchorNode.nodeType === Node.TEXT_NODE) {
            const parent = sel.anchorNode.parentElement;
            if (parent) {
              const matchSelector = 'a[href*="/dashboard/p/"], a[href*="/share/"], a[href^="mailto:"]';
              if (sel.anchorOffset === 0 && parent.previousElementSibling?.matches(matchSelector)) {
                linkEl = parent.previousElementSibling as HTMLElement;
              } else if (
                sel.anchorOffset === (sel.anchorNode.textContent?.length || 0) &&
                parent.nextElementSibling?.matches(matchSelector)
              ) {
                linkEl = parent.nextElementSibling as HTMLElement;
              }
            }
          }

          if (linkEl) {
            e.preventDefault();
            e.stopPropagation();
            linkEl.remove();
            hasUserEditedRef.current = true;
            handleContentChange();

            return;
          }
        }
      }
    };

    const handleCustomOpen = (e: Event) => {
      const customEv = e as CustomEvent<{ top?: number; left?: number }>;
      setTooltipPosition(customEv.detail?.top ? { top: customEv.detail.top, left: customEv.detail.left || 300 } : { top: 200, left: 300 });
      setMentionSearchQuery('');
      setMentionSelectedIndex(0);
      setIsMentionModalOpen(true);
    };

    const handleCustomMediaOpen = (e: Event) => {
      const customEv = e as CustomEvent<{ tab?: 'upload' | 'link' | 'unsplash' | 'giphy'; top?: number; left?: number }>;
      handleOpenMediaPicker(
        customEv.detail?.tab || 'upload',
        customEv.detail?.top ? { top: customEv.detail.top, left: customEv.detail.left || 300 } : getCursorPos()
      );
    };

    window.addEventListener('keydown', handleKeyDownCapture, true);
    window.addEventListener('open-page-mention', handleCustomOpen);
    window.addEventListener('open-media-picker', handleCustomMediaOpen);

    return () => {
      window.removeEventListener('keydown', handleKeyDownCapture, true);
      window.removeEventListener('open-page-mention', handleCustomOpen);
      window.removeEventListener('open-media-picker', handleCustomMediaOpen);
    };
  }, [
    isMentionModalOpen,
    mentionSearchQuery,
    mentionSelectedIndex,
    page.id,
    handleSelectMentionPage,
    handleContentChange,
    queryClient,
    handleOpenMediaPicker,
  ]);

  const handleInsertMedia = useCallback(
    (payload: MediaInsertPayload) => {
      if (!editor) return;
      try {
        const nextType =
          payload.type === 'video'
            ? 'video'
            : payload.type === 'audio'
              ? 'audio'
              : payload.type === 'file'
                ? 'file'
                : 'image';

        const replacingBlockId = replacingMediaBlockIdRef.current;
        replacingMediaBlockIdRef.current = null;

        if (replacingBlockId) {
          const targetBlock = editor.getBlock(replacingBlockId);
          if (targetBlock) {
            const updatedProps: Record<string, any> = {
              url: payload.url,
            };
            if (payload.caption !== undefined) {
              updatedProps.caption = payload.caption;
            }
            if (payload.name !== undefined) {
              updatedProps.name = payload.name;
            }
            editor.updateBlock(targetBlock, {
              type: nextType as any,
              props: updatedProps,
            });
            hasUserEditedRef.current = true;
            handleContentChange();
            return;
          }
        }

        const selection = editor.getTextCursorPosition();
        const currentBlock = selection?.block || editor.document[editor.document.length - 1];

        const newBlock: any = {
          type: nextType,
          props: {
            url: payload.url,
            ...(payload.caption ? { caption: payload.caption } : {}),
            ...(payload.name ? { name: payload.name } : {}),
          },
        };

        editor.insertBlocks([newBlock], currentBlock, 'after');
        hasUserEditedRef.current = true;
        handleContentChange();
      } catch (err) {
        console.error('Failed to insert media block:', err);
      }
    },
    [editor, handleContentChange]
  );

  // Immediate save on unmount if user edits exist
  useEffect(() => {
    return () => {
      if (hasUserEditedRef.current) {
        performServerSync(page.id);
      }
    };
  }, [page.id, performServerSync]);

  // Listen to local Yjs updates, buffer for 250ms, merge with Y.mergeUpdates, and stream to server
  useEffect(() => {
    if (!collab?.doc) return;
    const doc = collab.doc;
    const updateBuffer: Uint8Array[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushUpdates = () => {
      if (updateBuffer.length === 0) return;
      try {
        const merged = Y.mergeUpdates(updateBuffer);
        updateBuffer.length = 0;

        let binary = '';
        const len = merged.byteLength;
        for (let i = 0; i < len; i++) {
          binary += String.fromCharCode(merged[i]);
        }
        const updateBase64 = btoa(binary);

        syncPageUpdate({
          data: {
            pageId: page.id,
            updateData: updateBase64,
          },
        }).catch((err) => console.error('Failed to sync Yjs update vector:', err));
      } catch (err) {
        console.error('Error merging Yjs update vectors:', err);
        updateBuffer.length = 0;
      }
    };

    const handleYUpdate = (update: Uint8Array, origin: any) => {
      if (origin === 'server' || origin === collab.provider) return;
      updateBuffer.push(update);

      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          flushUpdates();
        }, 250);
      }
    };

    doc.on('update', handleYUpdate);
    return () => {
      doc.off('update', handleYUpdate);
      if (flushTimer) clearTimeout(flushTimer);
      flushUpdates();
    };
  }, [collab?.doc, collab?.provider, page.id]);

  // Sync remote block updates from DB when content changes elsewhere
  useEffect(() => {
    if (!editor) return;

    // Fast-path 1: NEVER replace the active document if the user is focused/typing in the editor or has unsaved edits
    const isEditorFocused = Boolean(
      editor.isFocused?.() ||
      (typeof document !== 'undefined' && editor.domElement && editor.domElement.contains(document.activeElement))
    );
    if (isEditorFocused || hasUserEditedRef.current) {
      return;
    }

    // Fast-path 2: Only sync if server updatedAt is truly newer than what we have already applied
    const currentServerTime = page.updatedAt ? new Date(page.updatedAt).getTime() : 0;
    const lastAppliedTime = lastAppliedUpdatedAtRef.current ? new Date(lastAppliedUpdatedAtRef.current).getTime() : 0;
    if (!currentServerTime || currentServerTime <= lastAppliedTime) {
      return;
    }

    const hasActivePeers = Boolean(
      collab?.provider?.awareness &&
      collab.provider.awareness.getStates().size > 1
    );

    let incomingBlocks: any[] | null = null;
    try {
      incomingBlocks = typeof page.content === 'string' ? JSON.parse(page.content) : page.content;
    } catch {
      incomingBlocks = null;
    }

    if (!Array.isArray(incomingBlocks) || incomingBlocks.length === 0) {
      lastAppliedUpdatedAtRef.current = page.updatedAt ? new Date(page.updatedAt).toISOString() : null;
      return;
    }

    // If active peers are concurrently connected in the WebRTC room and editor already has content,
    // let Yjs WebRTC handle live peer typing
    if (hasActivePeers && !isBlocksArrayEmpty(editor.document)) {
      lastAppliedUpdatedAtRef.current = page.updatedAt ? new Date(page.updatedAt).toISOString() : null;
      return;
    }

    const incomingCanonical = canonicalJson(incomingBlocks);
    if (incomingCanonical === lastSyncedHashRef.current || areBlocksEqual(editor.document, incomingBlocks)) {
      // Content already matches our synced hash or current in-memory document
      lastSyncedHashRef.current = incomingCanonical;
      lastAppliedUpdatedAtRef.current = page.updatedAt ? new Date(page.updatedAt).toISOString() : null;
      return;
    }

    // Re-verify that user didn't focus into editor while parsing JSON
    if (editor.isFocused?.() || hasUserEditedRef.current) {
      return;
    }

    try {
      isSyncingRemoteRef.current = true;
      lastSyncedHashRef.current = incomingCanonical;
      lastAppliedUpdatedAtRef.current = page.updatedAt ? new Date(page.updatedAt).toISOString() : null;
      clearOfflineDraft(page.id);
      editor.replaceBlocks(editor.document, incomingBlocks);
    } catch (err) {
      console.error('Error syncing remote blocks:', err);
    } finally {
      setTimeout(() => {
        isSyncingRemoteRef.current = false;
        hasUserEditedRef.current = false;
      }, 50);
    }
  }, [editor, page.content, page.updatedAt, collab]);

  // Neutralize SideMenuPlugin.isDragOrigin so BlockNote NEVER dispatches deleteSelection()
  useEffect(() => {
    const patchSideMenuView = () => {
      const sideMenuView = (editor as any)?.sideMenu?.view;
      if (sideMenuView && !sideMenuView.__dragOriginPatched) {
        sideMenuView.__dragOriginPatched = true;
        Object.defineProperty(sideMenuView, 'isDragOrigin', {
          get: () => false,
          set: () => { },
          configurable: true,
        });
      }
    };
    patchSideMenuView();
    const timer = setTimeout(patchSideMenuView, 100);
    return () => clearTimeout(timer);
  }, [editor]);

  // Shared Paint Hook for Editor Checklist Items
  const editorPaint = useDragPaint<string>({
    mode: 'invert',
    getItemState: (blockId) => {
      if (!editor) return false;
      const block = editor.getBlock(blockId);
      return Boolean((block?.props as any)?.checked);
    },
    onPaintItem: (blockId, nextState) => {
      if (!editor) return;
      const block = editor.getBlock(blockId);
      if (block) {
        try {
          editor.updateBlock(block, { props: { checked: nextState } });
        } catch { }
      }
    },
  });

  useEffect(() => {
    isPaintingRef.current = editorPaint.isPainting;
  }, [editorPaint.isPainting]);

  // Drag-to-paint checklist items functionality (boundary-based high performance, state-aware inversion)
  useEffect(() => {
    if (readOnly || !editor) return;

    const getCheckListItemInfo = (target: HTMLElement | null): { blockId: string | null; checkbox: HTMLInputElement | null } => {
      if (!target) return { blockId: null, checkbox: null };
      const checkItemContent = target.closest<HTMLElement>('.bn-block-content[data-content-type="checkListItem"]');
      const checkbox = target.closest<HTMLInputElement>('input[type="checkbox"]') || checkItemContent?.querySelector<HTMLInputElement>('input[type="checkbox"]') || null;
      const blockOuter = target.closest<HTMLElement>('[data-id]') || checkItemContent?.closest<HTMLElement>('[data-id]');
      const blockId = blockOuter?.getAttribute('data-id') || null;
      return { blockId, checkbox };
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;

      const target = e.target as HTMLElement;
      if (!target) return;

      // Explicitly protect text editing - never trigger checkbox toggle if clicking on text
      if (target.closest('.bn-inline-content') || target.closest('[contenteditable="true"]')) {
        return;
      }

      const { blockId, checkbox } = getCheckListItemInfo(target);
      if (!checkbox || !blockId) return;

      const isDirectCheckbox =
        target === checkbox ||
        target.closest('input[type="checkbox"]') !== null ||
        target.classList.contains('bn-checkbox');

      const checkboxRect = checkbox.getBoundingClientRect();
      const isCheckboxHitArea =
        isDirectCheckbox ||
        (e.clientX >= checkboxRect.left - 10 &&
          e.clientX <= checkboxRect.right + 2 &&
          e.clientY >= checkboxRect.top - 8 &&
          e.clientY <= checkboxRect.bottom + 8);

      if (isCheckboxHitArea) {
        e.preventDefault();
        isPointerDownRef.current = true;
        const block = editor.getBlock(blockId);
        const currentChecked = (block?.props as any)?.checked ?? checkbox?.checked ?? false;
        editorPaint.startPaint(blockId, currentChecked, e as any);
      }
    };

    const handlePointerOver = (e: PointerEvent) => {
      if (!editorPaint.isPainting || e.buttons !== 1 || isAutoSortingChecklistRef.current) return;
      const target = e.target as HTMLElement;
      if (!target) return;

      // Do not paint when hovering over text
      if (target.closest('.bn-inline-content') || target.closest('[contenteditable="true"]')) {
        return;
      }

      const { blockId, checkbox } = getCheckListItemInfo(target);
      if (!checkbox || !blockId) return;

      const isDirectCheckbox =
        target === checkbox ||
        target.closest('input[type="checkbox"]') !== null ||
        target.classList.contains('bn-checkbox');

      const checkboxRect = checkbox.getBoundingClientRect();
      const isCheckboxHitArea =
        isDirectCheckbox ||
        (e.clientX >= checkboxRect.left - 10 &&
          e.clientX <= checkboxRect.right + 2 &&
          e.clientY >= checkboxRect.top - 8 &&
          e.clientY <= checkboxRect.bottom + 8);

      if (isCheckboxHitArea) {
        const block = editor.getBlock(blockId);
        const currentChecked = block?.type === "checkListItem" ? block?.props.checked ?? checkbox?.checked ?? false : checkbox?.checked;
        editorPaint.paintItem(blockId, currentChecked);
      }
    };

    const handlePointerUp = () => {
      const wasInteracting = isPointerDownRef.current || editorPaint.isPainting;
      isPointerDownRef.current = false;
      if (wasInteracting) {
        setTimeout(() => {
          if (editor && !isPointerDownRef.current) {
            isAutoSortingChecklistRef.current = true;
            sortContiguousChecklists(editor, editor.document);
            setTimeout(() => {
              isAutoSortingChecklistRef.current = false;
            }, 120);
          }
        }, 60);
      }
    };

    const handleClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target) return;
      if (target.closest('.bn-inline-content') || target.closest('[contenteditable="true"]')) {
        return;
      }
      const checkbox = target.closest<HTMLInputElement>('input[type="checkbox"]');
      const checkItemContent = target.closest<HTMLElement>('.bn-block-content[data-content-type="checkListItem"]');
      if (checkbox && checkItemContent) {
        // Prevent duplicate toggles since pointerdown already handled the state transition
        e.preventDefault();
      }
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('pointerover', handlePointerOver, true);
    window.addEventListener('pointerup', handlePointerUp, true);
    window.addEventListener('pointercancel', handlePointerUp, true);
    window.addEventListener('click', handleClick, true);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('pointerover', handlePointerOver, true);
      window.removeEventListener('pointerup', handlePointerUp, true);
      window.removeEventListener('pointercancel', handlePointerUp, true);
      window.removeEventListener('click', handleClick, true);
    };
  }, [editor, readOnly, editorPaint]);

  // Execute custom block drop
  const executeDrop = useCallback(
    (clientX: number, clientY: number) => {
      let dragged = draggedBlockRef.current;
      if (!dragged) {
        dragged = editor.getSelection()?.blocks?.[0] || editor.getTextCursorPosition()?.block;
      }
      if (!dragged || !dragged.id) return;

      const dropTarget = getDropTarget(editor, clientX, clientY, dragged.id);
      if (!dropTarget) return;

      const { targetId, placement, nest } = dropTarget;
      if (targetId === dragged.id) return;

      const draggedBlockObj = editor.getBlock(dragged.id);
      if (!draggedBlockObj) return;

      if (isDescendant(draggedBlockObj, targetId)) return;

      try {
        if (nest) {
          const targetBlockObj = editor.getBlock(targetId);
          if (!targetBlockObj) return;

          editor.removeBlocks([dragged.id]);
          const currentChildren = Array.isArray(targetBlockObj.children)
            ? targetBlockObj.children
            : [];
          editor.updateBlock(targetBlockObj, {
            children: [...currentChildren, draggedBlockObj],
          });
        } else {
          editor.removeBlocks([dragged.id]);
          editor.insertBlocks([draggedBlockObj], targetId, placement);
        }

        handleContentChange();
      } catch (err) {
        console.error('Failed to move block:', err);
      }
    },
    [editor, handleContentChange]
  );

  // Position cursor at the end of line on mousedown to prevent ProseMirror from placing cursor at start
  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const target = e.target as HTMLElement;
    if (target.closest('.bn-side-menu') || target.closest('.bn-side-menu-wrapper') || target.closest('[data-prevent-marquee]')) {
      return;
    }
    const blockEl =
      target.closest('[data-id]') ||
      target.closest('.bn-block-outer') ||
      target.closest('.bn-block-content');
    if (!blockEl) return;

    const blockId =
      blockEl.getAttribute('data-id') ||
      blockEl.closest('[data-id]')?.getAttribute('data-id');
    if (!blockId || !editor) return;

    const inlineEl =
      blockEl.querySelector('.bn-inline-content') ||
      blockEl.querySelector('[data-content-type]');
    if (!inlineEl) return;

    const rect = inlineEl.getBoundingClientRect();
    if (e.clientX > rect.right + 4) {
      e.preventDefault();
      try {
        const block = editor.getBlock(blockId);
        if (block) {
          editor.setTextCursorPosition(block, 'end');
          editor.focus();
        }
      } catch {
        // fallback
      }
    }
  };

  // Helper to find scrollable container ancestor
  function findScrollContainer(element: HTMLElement | null): HTMLElement | Window {
    let parent = element?.parentElement;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      const style = window.getComputedStyle(parent);
      const hasScroll = parent.scrollHeight > parent.clientHeight + 10;
      const canScroll = style.overflowY === 'auto' || style.overflowY === 'scroll';
      if (hasScroll && canScroll) {
        return parent;
      }
      parent = parent.parentElement;
    }
    return window;
  }

  // Compute auto-scroll speed based on cursor distance to edges
  function computeAutoScrollSpeed(container: HTMLElement | Window, clientY: number): number {
    const edgeZone = 120; // Distance in pixels from edge to trigger auto-scroll
    const maxSpeed = 28; // Maximum scroll speed per frame

    if (container === window || !(container instanceof HTMLElement)) {
      const vh = window.innerHeight;
      if (clientY < edgeZone && clientY >= 0) {
        const ratio = Math.max(0, (edgeZone - clientY) / edgeZone);
        return -Math.max(5, Math.round(ratio * maxSpeed));
      }
      if (clientY > vh - edgeZone && clientY <= vh) {
        const ratio = Math.max(0, (clientY - (vh - edgeZone)) / edgeZone);
        return Math.max(5, Math.round(ratio * maxSpeed));
      }
      return 0;
    }

    const rect = container.getBoundingClientRect();
    if (clientY < rect.top + edgeZone && clientY >= rect.top - 20) {
      const ratio = Math.max(0, (rect.top + edgeZone - clientY) / edgeZone);
      return -Math.max(5, Math.round(ratio * maxSpeed));
    }
    if (clientY > rect.bottom - edgeZone && clientY <= rect.bottom + 20) {
      const ratio = Math.max(0, (clientY - (rect.bottom - edgeZone)) / edgeZone);
      return Math.max(5, Math.round(ratio * maxSpeed));
    }
    return 0;
  }

  // Global window drag & drop event listeners in capture phase to take full control
  useEffect(() => {
    let autoScrollRaf: number | null = null;
    let currentScrollTarget: HTMLElement | Window | null = null;
    let currentScrollSpeed = 0;
    let lastPointerPos: { x: number; y: number } | null = null;

    const startAutoScroll = (target: HTMLElement | Window, speed: number, x: number, y: number) => {
      currentScrollTarget = target;
      currentScrollSpeed = speed;
      lastPointerPos = { x, y };

      if (autoScrollRaf !== null) return;

      const tick = () => {
        if (!currentScrollTarget || currentScrollSpeed === 0) {
          autoScrollRaf = null;
          return;
        }

        if (currentScrollTarget === window || !(currentScrollTarget instanceof HTMLElement)) {
          window.scrollBy(0, currentScrollSpeed);
        } else {
          currentScrollTarget.scrollTop += currentScrollSpeed;
        }

        if (lastPointerPos && editor) {
          updateDropIndicator(editor, lastPointerPos.x, lastPointerPos.y, draggedBlockRef.current?.id);
        }

        autoScrollRaf = requestAnimationFrame(tick);
      };

      autoScrollRaf = requestAnimationFrame(tick);
    };

    const stopAutoScroll = () => {
      if (autoScrollRaf !== null) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
      currentScrollTarget = null;
      currentScrollSpeed = 0;
      lastPointerPos = null;
    };

    const handleDragStart = (e: DragEvent) => {
      const sideMenuView = (editor as any)?.sideMenu?.view;
      if (sideMenuView) {
        sideMenuView.isDragOrigin = false;
      }
      if (!draggedBlockRef.current) {
        const sideMenuBlock = (editor as any)?.sideMenu?.state?.block || (editor as any)?.sideMenu?.view?.state?.block;
        if (sideMenuBlock) {
          draggedBlockRef.current = sideMenuBlock;
        } else {
          const target = e.target as HTMLElement;
          const blockEl = target?.closest?.('[data-id]') as HTMLElement | null;
          const blockId = blockEl?.getAttribute('data-id');
          if (blockId) {
            draggedBlockRef.current = editor.getBlock(blockId);
          } else {
            const selBlock = editor.getSelection()?.blocks?.[0] || editor.getTextCursorPosition()?.block;
            if (selBlock) {
              draggedBlockRef.current = selBlock;
            }
          }
        }
      }
    };

    const handleDragOver = (e: DragEvent) => {
      const isOurDrag =
        !!draggedBlockRef.current ||
        (e.dataTransfer && e.dataTransfer.types.includes('blocknote/html'));
      if (!isOurDrag) return;

      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'move';
      }
      updateDropIndicator(editor, e.clientX, e.clientY, draggedBlockRef.current?.id);

      const editorDom = editor?.prosemirrorView?.dom || (e.target as HTMLElement);
      const scrollContainer = findScrollContainer(editorDom);
      const speed = computeAutoScrollSpeed(scrollContainer, e.clientY);

      if (speed !== 0) {
        startAutoScroll(scrollContainer, speed, e.clientX, e.clientY);
      } else {
        stopAutoScroll();
      }
    };

    const handleDrop = (e: DragEvent) => {
      stopAutoScroll();

      const isOurDrag =
        !!draggedBlockRef.current ||
        (e.dataTransfer && e.dataTransfer.types.includes('blocknote/html'));
      if (!isOurDrag) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      removeDropIndicator();

      const sideMenuView = (editor as any)?.sideMenu?.view;
      if (sideMenuView) {
        sideMenuView.isDragOrigin = false;
        sideMenuView.menuFrozen = false;
      }

      executeDrop(e.clientX, e.clientY);

      if (editor?.prosemirrorView) {
        (editor.prosemirrorView as any).dragging = null;
      }
      try {
        editor?.sideMenu?.unfreezeMenu?.();
        editor?.sideMenu?.blockDragEnd?.();
      } catch { }
      draggedBlockRef.current = null;
    };

    const handleDragEnd = () => {
      stopAutoScroll();
      removeDropIndicator();
      draggedBlockRef.current = null;
      const sideMenuView = (editor as any)?.sideMenu?.view;
      if (sideMenuView) {
        sideMenuView.isDragOrigin = false;
        sideMenuView.menuFrozen = false;
      }
      if (editor?.prosemirrorView) {
        (editor.prosemirrorView as any).dragging = null;
      }
      try {
        editor?.sideMenu?.unfreezeMenu?.();
        editor?.sideMenu?.blockDragEnd?.();
      } catch { }
    };

    window.addEventListener('dragstart', handleDragStart, true);
    window.addEventListener('dragover', handleDragOver, true);
    window.addEventListener('drop', handleDrop, true);
    window.addEventListener('dragend', handleDragEnd, true);

    return () => {
      stopAutoScroll();
      window.removeEventListener('dragstart', handleDragStart, true);
      window.removeEventListener('dragover', handleDragOver, true);
      window.removeEventListener('drop', handleDrop, true);
      window.removeEventListener('dragend', handleDragEnd, true);
      removeDropIndicator();
    };
  }, [editor, executeDrop]);

  // Multi-Block Marquee Selection & Visual Overlays
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const [selectedBlockIds, setSelectedBlockIds] = useState<string[]>([]);
  const [selectedBlockRects, setSelectedBlockRects] = useState<
    Array<{ id: string; left: number; top: number; width: number; height: number }>
  >([]);
  const selectedBlockIdsRef = useRef<string[]>([]);
  selectedBlockIdsRef.current = selectedBlockIds;

  // Helper to calculate exact bounding rectangles of selected blocks (Notion-identical individual block strips)
  const computeBlockRects = useCallback((ids: string[]) => {
    if (ids.length === 0) {
      setSelectedBlockRects([]);
      return;
    }

    const rects: Array<{ id: string; left: number; top: number; width: number; height: number }> = [];

    ids.forEach((id) => {
      const el = (
        document.querySelector(`.bn-block-outer[data-id="${id}"], [data-id="${id}"], [data-block-id="${id}"]`) ||
        Array.from(document.querySelectorAll('[data-id]')).find((e) => e.getAttribute('data-id') === id)
      ) as HTMLElement | null;

      if (el) {
        const container = (el.closest('.bn-block-outer') || el.closest('.bn-block') || el) as HTMLElement;
        const r = container.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rects.push({
            id,
            left: r.left - 4,
            top: r.top + 2,
            width: r.width + 8,
            height: Math.max(18, r.height - 4),
          });
        }
      }
    });

    setSelectedBlockRects(rects);
  }, []);

  // Custom intersection calculator directly checking editor blocks and DOM
  const getIntersectingBlocks = useCallback(
    (box: { left: number; top: number; width: number; height: number }, isAdditive: boolean, initialIds: string[]) => {
      const marqueeRect = {
        left: box.left,
        top: box.top,
        right: box.left + box.width,
        bottom: box.top + box.height,
      };

      const newSelected = new Set<string>(isAdditive ? initialIds : []);

      // 1. Iterate over all blocks in editor.document if available
      const docBlocks = editor?.document || [];
      for (const block of docBlocks) {
        if (!block?.id) continue;
        const el = (
          document.querySelector(`.bn-block-outer[data-id="${block.id}"], [data-id="${block.id}"], [data-block-id="${block.id}"]`) ||
          Array.from(document.querySelectorAll('[data-id]')).find((e) => e.getAttribute('data-id') === block.id)
        ) as HTMLElement | null;

        if (el) {
          const container = (el.closest('.bn-block-outer') || el.closest('.bn-block') || el) as HTMLElement;
          const rect = container.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;

          const intersects = !(
            rect.right < marqueeRect.left ||
            rect.left > marqueeRect.right ||
            rect.bottom < marqueeRect.top ||
            rect.top > marqueeRect.bottom
          );

          if (intersects) {
            newSelected.add(block.id);
          }
        }
      }

      // 2. Fallback: Check all .bn-block-outer or [data-id] DOM elements
      if (newSelected.size === 0) {
        const domBlocks = Array.from(document.querySelectorAll('.bn-block-outer, .bn-block, [data-id]')) as HTMLElement[];
        for (const el of domBlocks) {
          const id =
            el.getAttribute('data-id') ||
            el.getAttribute('data-block-id') ||
            el.querySelector('[data-id]')?.getAttribute('data-id') ||
            el.closest('[data-id]')?.getAttribute('data-id');
          if (!id) continue;

          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;

          const intersects = !(
            rect.right < marqueeRect.left ||
            rect.left > marqueeRect.right ||
            rect.bottom < marqueeRect.top ||
            rect.top > marqueeRect.bottom
          );

          if (intersects) {
            newSelected.add(id);
          }
        }
      }

      return Array.from(newSelected);
    },
    [editor]
  );

  // Sync visual selection overlays whenever selectedBlockIds changes
  useEffect(() => {
    computeBlockRects(selectedBlockIds);

    const handleUpdate = () => {
      if (selectedBlockIdsRef.current.length > 0) {
        computeBlockRects(selectedBlockIdsRef.current);
      }
    };

    window.addEventListener('scroll', handleUpdate, { passive: true });
    window.addEventListener('resize', handleUpdate, { passive: true });

    return () => {
      window.removeEventListener('scroll', handleUpdate);
      window.removeEventListener('resize', handleUpdate);
    };
  }, [selectedBlockIds, computeBlockRects]);

  const {
    isSelecting: isMarqueeSelecting,
    marqueeBox,
    handlePointerDown: handleMarqueePointerDown,
    clearSelection: clearMarqueeSelection,
  } = useMarqueeSelect({
    getIntersectingItems: getIntersectingBlocks,
    disabled: readOnly,
    globalPointerDown: true,
    textSelector: '.bn-inline-content, [data-content-type]',
    ignoreSelector:
      'input, textarea, button, select, a[href], .bn-side-menu, .bn-drag-handle, .mantine-Menu-dropdown, [role="menu"], [role="menuitem"], [role="dialog"], [data-prevent-marquee]',
    onSelectionChange: (ids) => {
      setSelectedBlockIds(ids);
      computeBlockRects(ids);
    },
    onSelectionEnd: (ids) => {
      setSelectedBlockIds(ids);
      computeBlockRects(ids);
    },
  });

  // Handle keyboard shortcuts when multiple blocks are selected
  useEffect(() => {
    if (selectedBlockIds.length === 0 || !editor || readOnly) return;

    const handleKeyDown = async (e: KeyboardEvent) => {
      // 1. Delete / Backspace: remove selected blocks
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        e.stopPropagation();

        try {
          const blocksToRemove = selectedBlockIds
            .map((id) => editor.getBlock(id))
            .filter((b): b is NonNullable<typeof b> => Boolean(b));

          if (blocksToRemove.length > 0) {
            editor.removeBlocks(blocksToRemove as any);
            handleContentChange();
          }
        } catch (err) {
          console.error('Failed to remove blocks:', err);
        }

        setSelectedBlockIds([]);
        clearMarqueeSelection();
        return;
      }

      // 2. Escape: clear selection
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setSelectedBlockIds([]);
        clearMarqueeSelection();
        return;
      }

      // 3. Copy (Cmd+C / Ctrl+C)
      if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'C')) {
        e.preventDefault();
        try {
          const blocks = selectedBlockIds
            .map((id) => editor.getBlock(id))
            .filter((b): b is NonNullable<typeof b> => Boolean(b));
          if (blocks.length > 0) {
            await copyBlocksToClipboard(blocks, editor);
          }
        } catch (err) {
          console.error('Failed to copy blocks:', err);
        }
        return;
      }

      // 4. Cut (Cmd+X / Ctrl+X)
      if ((e.metaKey || e.ctrlKey) && (e.key === 'x' || e.key === 'X')) {
        e.preventDefault();
        try {
          const blocks = selectedBlockIds
            .map((id) => editor.getBlock(id))
            .filter((b): b is NonNullable<typeof b> => Boolean(b));
          if (blocks.length > 0) {
            await copyBlocksToClipboard(blocks, editor);
            editor.removeBlocks(blocks as any);
            handleContentChange();
          }
        } catch (err) {
          console.error('Failed to cut blocks:', err);
        }
        setSelectedBlockIds([]);
        clearMarqueeSelection();
        return;
      }

      // 5. Paste (Cmd+V / Ctrl+V) over selected blocks
      if ((e.metaKey || e.ctrlKey) && (e.key === 'v' || e.key === 'V')) {
        e.preventDefault();
        e.stopPropagation();
        try {
          const blocksToInsert = await getBlocksFromClipboard(undefined, editor);
          if (blocksToInsert && blocksToInsert.length > 0) {
            editor.replaceBlocks(selectedBlockIds as any, blocksToInsert);
            setSelectedBlockIds([]);
            clearMarqueeSelection();
            hasUserEditedRef.current = true;
            handleContentChange();
            return;
          }

          // Fallback to text from clipboard
          const text = await navigator.clipboard.readText();
          if (text) {
            let parsed: any[] | null = null;
            try {
              parsed = await editor.tryParseMarkdownToBlocks(text);
            } catch {}
            if (parsed && parsed.length > 0) {
              editor.replaceBlocks(selectedBlockIds as any, parsed);
            } else {
              const lines = text.split(/\r?\n/).filter(Boolean);
              const newBlocks = lines.length > 0
                ? lines.map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line, styles: {} }] }))
                : [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }];
              editor.replaceBlocks(selectedBlockIds as any, newBlocks as any);
            }
            setSelectedBlockIds([]);
            clearMarqueeSelection();
            hasUserEditedRef.current = true;
            handleContentChange();
          }
        } catch (err) {
          console.error('Failed to paste into selected blocks:', err);
        }
        return;
      }

      // 6. Select All (Cmd+A / Ctrl+A)
      if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        const allIds = editor.document.map((b: any) => b.id);
        setSelectedBlockIds(allIds);
        computeBlockRects(allIds);
        return;
      }

      // 7. Duplicate (Cmd+D / Ctrl+D)
      if ((e.metaKey || e.ctrlKey) && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        try {
          const blocks = selectedBlockIds
            .map((id) => editor.getBlock(id))
            .filter((b): b is NonNullable<typeof b> => Boolean(b));

          if (blocks.length > 0) {
            const lastBlock = blocks[blocks.length - 1] as any;
            const clonedBlocks = cloneBlocksWithoutIds(blocks);
            if (lastBlock?.id) {
              editor.insertBlocks(clonedBlocks as any, lastBlock.id, 'after');
              handleContentChange();
            }
          }
        } catch (err) {
          console.error('Failed to duplicate blocks:', err);
        }
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [selectedBlockIds, editor, readOnly, clearMarqueeSelection, handleContentChange, computeBlockRects]);

  // Handle capture-phase paste events for clean block-to-block insertion
  useEffect(() => {
    if (!editor || readOnly) return;

    const handlePasteCapture = (e: ClipboardEvent) => {
      // 1. If multi-block selection is active, replace selected blocks
      if (selectedBlockIdsRef.current.length > 0) {
        e.preventDefault();
        e.stopPropagation();

        const blocksToInsert = getBlocksFromClipboardEventSync(e);
        if (blocksToInsert && blocksToInsert.length > 0) {
          try {
            editor.replaceBlocks(selectedBlockIdsRef.current as any, blocksToInsert);
            setSelectedBlockIds([]);
            clearMarqueeSelection();
            hasUserEditedRef.current = true;
            handleContentChange();
          } catch (err) {
            console.error('Failed to replace selected blocks on paste:', err);
          }
          return;
        }

        const text = e.clipboardData?.getData('text/plain') || '';
        if (text) {
          (async () => {
            try {
              let parsed: any[] | null = null;
              try {
                parsed = await editor.tryParseMarkdownToBlocks(text);
              } catch {}
              if (parsed && parsed.length > 0) {
                editor.replaceBlocks(selectedBlockIdsRef.current as any, parsed);
              } else {
                const lines = text.split(/\r?\n/).filter(Boolean);
                const newBlocks = lines.length > 0
                  ? lines.map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line, styles: {} }] }))
                  : [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }];
                editor.replaceBlocks(selectedBlockIdsRef.current as any, newBlocks as any);
              }
              setSelectedBlockIds([]);
              clearMarqueeSelection();
              hasUserEditedRef.current = true;
              handleContentChange();
            } catch (err) {
              console.error('Failed to paste text into selected blocks:', err);
            }
          })();
        }
        return;
      }

      // 2. If block-level data was copied, intercept synchronously before BlockNote's paste handler
      const blocksToInsert = getBlocksFromClipboardEventSync(e);
      if (blocksToInsert && blocksToInsert.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        try {
          const cursor = editor.getTextCursorPosition();
          const currentBlock = cursor?.block;
          if (currentBlock) {
            const isCurrentEmptyParagraph = isBlocksArrayEmpty([currentBlock]);
            const isCurrentEmptyChecklist =
              currentBlock.type === 'checkListItem' &&
              (!currentBlock.content || (Array.isArray(currentBlock.content) && currentBlock.content.length === 0)) &&
              (!currentBlock.children || (Array.isArray(currentBlock.children) && currentBlock.children.length === 0));

            if (isCurrentEmptyParagraph) {
              editor.replaceBlocks([currentBlock.id], blocksToInsert);
            } else if (isCurrentEmptyChecklist) {
              if (
                blocksToInsert.length === 1 &&
                blocksToInsert[0].type === 'paragraph' &&
                (!blocksToInsert[0].children || blocksToInsert[0].children.length === 0)
              ) {
                editor.updateBlock(currentBlock, { content: blocksToInsert[0].content });
              } else if (blocksToInsert[0].type === 'checkListItem') {
                editor.replaceBlocks([currentBlock.id], blocksToInsert);
              } else {
                editor.insertBlocks(blocksToInsert, currentBlock.id, 'after');
              }
            } else {
              editor.insertBlocks(blocksToInsert, currentBlock.id, 'after');
            }
          } else {
            const lastBlock = editor.document[editor.document.length - 1];
            if (lastBlock?.id) {
              editor.insertBlocks(blocksToInsert, lastBlock.id, 'after');
            }
          }
          hasUserEditedRef.current = true;
          handleContentChange();
        } catch (err) {
          console.error('Failed to paste blocks:', err);
        }
        return;
      }
    };

    const handleNativeCopyOrCut = () => {
      if ((window as any).__notlingIsCustomBlockCopying) {
        return;
      }
      (window as any).__notlingCopiedBlocks = null;
      (window as any).__notlingCopiedBlocksPlainText = null;
    };

    const container = editorContainerRef.current;
    if (container) {
      container.addEventListener('paste', handlePasteCapture, true);
    }
    window.addEventListener('copy', handleNativeCopyOrCut, true);
    window.addEventListener('cut', handleNativeCopyOrCut, true);

    return () => {
      if (container) {
        container.removeEventListener('paste', handlePasteCapture, true);
      }
      window.removeEventListener('copy', handleNativeCopyOrCut, true);
      window.removeEventListener('cut', handleNativeCopyOrCut, true);
    };
  }, [editor, readOnly, clearMarqueeSelection, handleContentChange]);

  const CustomFormattingToolbar = useCallback(() => {
    const defaultItems = getFormattingToolbarItems();
    return (
      <FormattingToolbar>
        {defaultItems.map((item) =>
          item.key === 'replaceFileButton' ? (
            <CustomFileReplaceButton
              key="replaceFileButton"
              onReplaceBlock={(blockId, pos) => handleOpenMediaPicker('upload', pos, blockId)}
            />
          ) : (
            item
          )
        )}
      </FormattingToolbar>
    );
  }, [handleOpenMediaPicker]);

  const CustomDragHandleMenu = useCallback(
    (menuProps: any) => (
      <DragHandleMenu {...menuProps}>
        <CustomActionMenu
          editor={editor}
          block={menuProps.block}
          freezeMenu={menuProps.freezeMenu}
          unfreezeMenu={menuProps.unfreezeMenu}
          userName={userName}
          pageUpdatedAt={page.updatedAt}
          onContentChange={handleContentChange}
          onOpenMentionModal={() => {
            setTooltipPosition(getCursorPos());
            setMentionSearchQuery('');
            setMentionSelectedIndex(0);
            setIsMentionModalOpen(true);
          }}
          onOpenMediaPicker={handleOpenMediaPicker}
        />
      </DragHandleMenu>
    ),
    [editor, userName, page.updatedAt, handleOpenMediaPicker, getCursorPos, handleContentChange]
  );

  return (
    <div
      ref={editorContainerRef}
      className={`min-h-[420px] relative ${readOnly ? 'bn-read-only cursor-default select-text' : ''}`}
      onPointerDown={handleMarqueePointerDown}
      onClick={(e) => {
        if (selectedBlockIds.length > 0 && !isMarqueeSelecting) {
          setSelectedBlockIds([]);
          clearMarqueeSelection();
        }
        handleContainerClick(e);
      }}
      onMouseDown={(e) => {
        if (selectedBlockIds.length > 0 && !isMarqueeSelecting) {
          const target = e.target as HTMLElement;
          if (!target.closest('.bn-marquee-box')) {
            setSelectedBlockIds([]);
            clearMarqueeSelection();
          }
        }
        if (!readOnly) handleMouseDown(e);
      }}
      onKeyDown={() => {
        if (!readOnly) hasUserEditedRef.current = true;
        if (selectedBlockIds.length > 0) {
          setSelectedBlockIds([]);
          clearMarqueeSelection();
        }
      }}
      onInput={() => {
        if (!readOnly) hasUserEditedRef.current = true;
      }}
      onPaste={() => {
        if (!readOnly) hasUserEditedRef.current = true;
      }}
    >
      {/* Visual Floating Highlights for Multi-Selected Blocks */}
      {selectedBlockRects.map((rect) => (
        <div
          key={rect.id}
          className="bn-block-selection-overlay"
          style={{
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          }}
        />
      ))}

      {/* Marquee Selection Rectangle Overlay */}
      {isMarqueeSelecting && marqueeBox && (
        <div
          className="bn-marquee-box"
          style={{
            left: `${marqueeBox.left}px`,
            top: `${marqueeBox.top}px`,
            width: `${marqueeBox.width}px`,
            height: `${marqueeBox.height}px`,
          }}
        />
      )}
      <BlockNoteView
        editor={editor}
        editable={!readOnly}
        theme={isDark ? 'dark' : 'light'}
        sideMenu={false}
        slashMenu={false}
        formattingToolbar={false}
        linkToolbar={false}
        filePanel={false}
        onChange={readOnly ? undefined : handleContentChange}
      >
        {!readOnly && (
          <>
            <FormattingToolbarController
              formattingToolbar={CustomFormattingToolbar}
              floatingOptions={{
                placement: isMobile ? 'bottom-start' : 'top-start',
              }}
            />
            <LinkToolbarController
              floatingOptions={{
                placement: isMobile ? 'bottom-start' : 'top-start',
              }}
            />
            <SuggestionMenuController
              triggerCharacter="/"
              getItems={getSlashMenuItems}
            />
            <SideMenuController
              sideMenu={(props) => (
                <div
                  className="bn-side-menu-wrapper"
                  data-prevent-marquee="true"
                  onMouseEnter={() => {
                    if (props.block?.id) {
                      draggedBlockRef.current = props.block;
                    }
                  }}
                  onMouseLeave={() => {
                    if (!editor?.prosemirrorView || !(editor.prosemirrorView as any).dragging) {
                      draggedBlockRef.current = null;
                    }
                  }}
                >
                  <SideMenu
                    {...props}
                    blockDragStart={(event, block) => {
                      draggedBlockRef.current = block;
                      if (event.dataTransfer) {
                        try {
                          event.dataTransfer.effectAllowed = 'move';
                          event.dataTransfer.setData('blocknote/html', block?.id || '');
                          event.dataTransfer.setData('text/plain', block?.id || '');

                          const blockEl = (document.querySelector(
                            `.bn-block-outer[data-id="${block.id}"], [data-id="${block.id}"]`
                          ) || document.querySelector(`[data-block-id="${block.id}"]`)) as HTMLElement | null;

                          if (blockEl) {
                            const clone = blockEl.cloneNode(true) as HTMLElement;
                            clone.style.position = 'absolute';
                            clone.style.top = '-9999px';
                            clone.style.left = '-9999px';
                            clone.style.opacity = '0.85';
                            clone.style.pointerEvents = 'none';
                            clone.style.width = `${Math.min(blockEl.offsetWidth || 500, 600)}px`;
                            clone.classList.add('bn-drag-preview');
                            document.body.appendChild(clone);
                            event.dataTransfer.setDragImage(clone, 20, 20);
                            setTimeout(() => {
                              if (clone.parentNode) {
                                clone.parentNode.removeChild(clone);
                              }
                            }, 0);
                          }
                        } catch (err) {
                          console.error('Error during block drag start:', err);
                        }
                      }
                    }}
                    blockDragEnd={() => {
                      removeDropIndicator();
                      draggedBlockRef.current = null;
                      const sideMenuView = (editor as any)?.sideMenu?.view;
                      if (sideMenuView) {
                        sideMenuView.isDragOrigin = false;
                        sideMenuView.menuFrozen = false;
                      }
                      if (editor?.prosemirrorView) {
                        (editor.prosemirrorView as any).dragging = null;
                      }
                      try {
                        editor?.sideMenu?.unfreezeMenu?.();
                      } catch { }
                    }}
                    dragHandleMenu={CustomDragHandleMenu}
                  />
                </div>
              )}
            />
          </>
        )}
      </BlockNoteView>

      {!readOnly && (
        <MobileEditorToolbar
          editor={editor}
          onOpenMediaPicker={handleOpenMediaPicker}
          onOpenMentionModal={() => {
            setTooltipPosition(getCursorPos());
            setMentionSearchQuery('');
            setMentionSelectedIndex(0);
            setIsMentionModalOpen(true);
          }}
        />
      )}

      <FindAndReplaceBar
        editor={editor}
        isOpen={isFindOpen}
        initialMode={findMode}
        initialQuery={findInitialQuery}
        readOnly={readOnly}
        onClose={() => setIsFindOpen(false)}
      />

      <PageMentionTooltip
        isOpen={isMentionModalOpen}
        onClose={() => setIsMentionModalOpen(false)}
        onSelectItem={handleSelectMentionPage}
        currentPageId={page.id}
        searchQuery={mentionSearchQuery}
        selectedIndex={mentionSelectedIndex}
        onHoverIndex={(idx) => setMentionSelectedIndex(idx)}
        position={tooltipPosition}
      />

      <MediaPickerModal
        isOpen={isMediaPickerOpen}
        onClose={() => {
          replacingMediaBlockIdRef.current = null;
          setIsMediaPickerOpen(false);
        }}
        onSelectMedia={handleInsertMedia}
        initialTab={mediaPickerInitialTab}
        position={mediaPickerPosition}
      />
    </div>
  );
};
