import {
  Check,
  ChevronDown,
  File as FileIcon,
  Folder,
  KeyRound,
  Pin,
  Search,
  Upload,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import appIcon from '../assets/icon.png';
import { getMiniDragIcon, MINI_DRAG_ICON_DATA_URL } from '../lib/drag-icon';
import { classifyLocally } from '../lib/local-classifier';
import { ensureClipsLocalPaths } from '../lib/media-materialize';
import { maskNonApiSecretText, scanWithPrivacyGuard } from '../lib/privacy-guard';
import type { BuiltinClipCategory, ClipItem } from '../types/clip';

const STORAGE_KEY = 'ai-clipper:clips:v1';
const MAX_CAPTURE_BYTES = 50 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(png|jpe?g|jpag|webp|gif|bmp|svg|avif|heic|ico|tiff?)$/i;

function isImageClip(clip: ClipItem): boolean {
  if (clip.kind === 'image') return true;
  if (clip.media?.mimeType?.startsWith('image/')) return true;
  const name = clip.media?.fileName || clip.media?.localPath || '';
  return IMAGE_EXT_RE.test(name);
}

function inferImageMimeFromName(fileName: string, fallbackType: string): string {
  if (fallbackType) return fallbackType;
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
    case 'jpag':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'svg':
      return 'image/svg+xml';
    case 'avif':
      return 'image/avif';
    case 'heic':
      return 'image/heic';
    case 'ico':
      return 'image/x-icon';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    default:
      return 'application/octet-stream';
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

const CUSTOM_CATEGORIES_KEY = 'ai-clipper:custom-categories:v1';
const HIDDEN_BUILTINS_KEY = 'ai-clipper:hidden-builtins:v1';
const CATEGORY_ORDER_KEY = 'ai-clipper:category-order:v1';
const DRAWER_FOLDERS_KEY = 'ai-clipper:drawer-folders:v1';

const BUILTIN_CATEGORIES: BuiltinClipCategory[] = [
  'image',
  'file',
  'code',
  'error',
  'url',
  'secret',
  'note',
];

const BUILTIN_LABELS: Record<BuiltinClipCategory, string> = {
  code: 'Code',
  url: 'URL',
  error: 'Error Log',
  secret: 'Secret',
  image: 'Image',
  file: 'File',
  note: 'Note',
};

interface StoredCustomCategory {
  id: string;
  label: string;
  baseType?: string;
}

function loadCustomCategories(): StoredCustomCategory[] {
  try {
    const raw = localStorage.getItem(CUSTOM_CATEGORIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredCustomCategory[]) : [];
  } catch {
    return [];
  }
}

function loadHiddenBuiltins(): BuiltinClipCategory[] {
  try {
    const raw = localStorage.getItem(HIDDEN_BUILTINS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as BuiltinClipCategory[]) : [];
  } catch {
    return [];
  }
}

function loadCategoryOrder(): string[] {
  try {
    const raw = localStorage.getItem(CATEGORY_ORDER_KEY);
    if (!raw) return [...BUILTIN_CATEGORIES];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? (parsed as string[])
      : [...BUILTIN_CATEGORIES];
  } catch {
    return [...BUILTIN_CATEGORIES];
  }
}

function loadSelectedFolders(): string[] {
  try {
    const raw = localStorage.getItem(DRAWER_FOLDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseClips(raw: string | null | undefined): ClipItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ClipItem[]) : [];
  } catch {
    return [];
  }
}

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(
    0,
    Math.floor((Date.now() - new Date(iso).getTime()) / 1000),
  );
  if (diffSec < 60) return 'now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function QuickDrawer() {
  const [clips, setClips] = useState<ClipItem[]>(() =>
    parseClips(window.electronAPI?.initialClipsJson),
  );
  const [customCategories, setCustomCategories] = useState<
    StoredCustomCategory[]
  >(() => loadCustomCategories());
  const [hiddenBuiltins, setHiddenBuiltins] = useState<BuiltinClipCategory[]>(
    () => loadHiddenBuiltins(),
  );
  const [categoryOrder, setCategoryOrder] = useState<string[]>(() =>
    loadCategoryOrder(),
  );
  const [selectedFolders, setSelectedFolders] = useState<string[]>(() =>
    loadSelectedFolders(),
  );
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [dropStatus, setDropStatus] = useState<string | null>(null);
  const [copiedIds, setCopiedIds] = useState<string[]>([]);
  const [drawerShortcutLabel, setDrawerShortcutLabel] = useState(
    window.electronAPI?.platform === 'win32' ? 'Ctrl+Alt+V' : '⌥⌘V',
  );

  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const clipListRef = useRef<HTMLUListElement>(null);
  const scrollByKeyboardRef = useRef(false);
  const folderMenuRef = useRef<HTMLDivElement>(null);
  const dropStatusTimerRef = useRef<number | null>(null);
  const isClosingRef = useRef(false);
  const isInternalDragRef = useRef(false);
  const pointerDragRef = useRef<{
    clip: ClipItem;
    el: HTMLElement;
    startX: number;
    startY: number;
  } | null>(null);
  const suppressNextClickRef = useRef(false);

  const refreshFoldersFromStorage = useCallback(() => {
    const custom = loadCustomCategories();
    const hidden = loadHiddenBuiltins();
    const order = loadCategoryOrder();
    setCustomCategories(custom);
    setHiddenBuiltins(hidden);
    setCategoryOrder(order);
    const validIds = new Set<string>([
      ...BUILTIN_CATEGORIES.filter((id) => !hidden.includes(id)),
      ...custom.map((c) => c.id),
    ]);
    setSelectedFolders((prev) => prev.filter((id) => validIds.has(id)));
  }, []);

  const isRefreshingRef = useRef(false);

  const refreshClips = useCallback(async () => {
    refreshFoldersFromStorage();
    if (!window.electronAPI?.loadClips || isRefreshingRef.current) return;
    isRefreshingRef.current = true;
    try {
      const raw = await window.electronAPI.loadClips();
      if (raw !== undefined) {
        setClips(raw ? parseClips(raw) : []);
      }
    } catch {
      // Ignore read errors
    } finally {
      isRefreshingRef.current = false;
    }
  }, [refreshFoldersFromStorage]);

  const slideOutAndHide = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    void window.electronAPI?.hideDrawer?.();
  }, []);

  useEffect(() => {
    searchRef.current?.focus();

    const unsubOpen = window.electronAPI?.onDrawerOpen?.(() => {
      isClosingRef.current = false;
      setQuery('');
      setSelectedIndex(0);
      setSelectedIds([]);
      setIsDragging(false);
      setDropStatus(null);
      setCopiedIds([]);
      setFolderMenuOpen(false);
      refreshFoldersFromStorage();
      searchRef.current?.focus();
    });

    const unsubClose = window.electronAPI?.onDrawerClose?.(() => {
      slideOutAndHide();
    });

    const unsubUpdated = window.electronAPI?.onClipsUpdated?.(() => {
      void refreshClips();
    });

    const isWin = window.electronAPI?.platform === 'win32';
    const formatBadge = (raw: string) =>
      isWin
        ? raw
            .replace(/CmdOrCtrl/gi, 'Ctrl')
            .replace(/Control|Ctrl/gi, 'Ctrl')
            .replace(/Super|Cmd|Command/gi, 'Win')
            .replace(/Alt|Option/gi, 'Alt')
            .replace(/Shift/gi, 'Shift')
        : raw
            .replace(/CmdOrCtrl/gi, '⌘')
            .replace(/Super|Cmd|Command/gi, '⌘')
            .replace(/Control|Ctrl/gi, '⌃')
            .replace(/Alt|Option/gi, '⌥')
            .replace(/Shift/gi, '⇧')
            .replace(/\+/g, '');

    void window.electronAPI?.getShortcuts?.().then((cfg) => {
      if (cfg?.drawerShortcut) setDrawerShortcutLabel(formatBadge(cfg.drawerShortcut));
    });
    const unsubShortcuts = window.electronAPI?.onShortcutsUpdated?.((cfg) => {
      if (cfg?.drawerShortcut) setDrawerShortcutLabel(formatBadge(cfg.drawerShortcut));
    });

    return () => {
      if (dropStatusTimerRef.current !== null) {
        window.clearTimeout(dropStatusTimerRef.current);
      }
      unsubOpen?.();
      unsubClose?.();
      unsubUpdated?.();
      unsubShortcuts?.();
    };
  }, [refreshClips, refreshFoldersFromStorage, slideOutAndHide]);

  useEffect(() => {
    try {
      localStorage.setItem(DRAWER_FOLDERS_KEY, JSON.stringify(selectedFolders));
    } catch {
      // Ignore storage errors
    }
  }, [selectedFolders]);

  useEffect(() => {
    if (!folderMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        folderMenuRef.current &&
        !folderMenuRef.current.contains(e.target as Node)
      ) {
        setFolderMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, [folderMenuOpen]);

  const isSecret = useCallback(
    (clip: ClipItem) => {
      if (clip.isSensitive || clip.category === 'secret') return true;
      const custom = customCategories.find((c) => c.id === clip.category);
      return custom?.baseType === 'secret';
    },
    [customCategories],
  );

  const getCategoryLabel = useCallback(
    (cat: string) => {
      if (cat in BUILTIN_LABELS) {
        return BUILTIN_LABELS[cat as BuiltinClipCategory];
      }
      const custom = customCategories.find((c) => c.id === cat);
      return custom ? custom.label : cat;
    },
    [customCategories],
  );

  const availableFolders = useMemo(() => {
    const visibleBuiltins = BUILTIN_CATEGORIES.filter(
      (id) => !hiddenBuiltins.includes(id),
    );
    const activeSet = new Set<string>([
      ...visibleBuiltins,
      ...customCategories.map((c) => c.id),
    ]);
    const ordered = categoryOrder.filter((id) => activeSet.has(id));
    for (const id of activeSet) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    return ordered.map((id) => ({ id, label: getCategoryLabel(id) }));
  }, [hiddenBuiltins, customCategories, categoryOrder, getCategoryLabel]);

  const activeFolderSet = useMemo(
    () => new Set(selectedFolders),
    [selectedFolders],
  );

  const folderButtonLabel = useMemo(() => {
    if (selectedFolders.length === 0) return 'All Folders';
    if (selectedFolders.length === 1) {
      return getCategoryLabel(selectedFolders[0]);
    }
    return `${selectedFolders.length} Folders`;
  }, [selectedFolders, getCategoryLabel]);

  const folderButtonTitle = useMemo(() => {
    if (selectedFolders.length === 0) return 'Showing all folders';
    return selectedFolders.map(getCategoryLabel).join(', ');
  }, [selectedFolders, getCategoryLabel]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = clips
      .filter((clip) => {
        if (
          activeFolderSet.size > 0 &&
          !activeFolderSet.has(clip.category)
        ) {
          return false;
        }
        if (!q) return true;
        const secret = isSecret(clip);
        const hay = secret
          ? `${clip.title ?? ''} ${clip.category} ${clip.tags.join(' ')}`
          : `${clip.title ?? ''} ${clip.content} ${clip.category} ${clip.tags.join(' ')}`;
        return hay.toLowerCase().includes(q);
      })
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
    return q ? list : list.slice(0, 50);
  }, [clips, query, activeFolderSet, isSecret]);

  const activeClip = useMemo(
    () => filtered[selectedIndex] ?? filtered[0] ?? null,
    [filtered, selectedIndex],
  );

  const multiSelectedClips = useMemo(() => {
    if (selectedIds.length === 0) return activeClip ? [activeClip] : [];
    const idSet = new Set(selectedIds);
    return filtered.filter((c) => idSet.has(c.id));
  }, [filtered, selectedIds, activeClip]);

  const isMultiSelectActive = multiSelectedClips.length > 1;

  const handlePickClip = useCallback(
    async (clip: ClipItem) => {
      if (window.electronAPI) {
        if (clip.kind === 'image') {
          await window.electronAPI.writeImage({
            localPath: clip.media?.localPath,
            dataUrl: clip.media?.dataUrl,
          });
        } else if (clip.kind === 'file' && clip.media?.localPath) {
          await window.electronAPI.writeFile(clip.media.localPath);
        } else {
          await window.electronAPI.writeClipboard(clip.content);
        }
      }
      setCopiedIds([clip.id]);
      window.setTimeout(() => {
        slideOutAndHide();
      }, 140);
    },
    [slideOutAndHide],
  );

  const handlePickMultiple = useCallback(
    async (targets: ClipItem[]) => {
      if (targets.length === 0) return;
      if (targets.length === 1) {
        await handlePickClip(targets[0]);
        return;
      }
      const { paths, updatedById } = await ensureClipsLocalPaths(targets);
      if (Object.keys(updatedById).length > 0) {
        setClips((prev) =>
          prev.map((c) =>
            updatedById[c.id] && c.media
              ? { ...c, media: { ...c.media, localPath: updatedById[c.id] } }
              : c,
          ),
        );
      }
      if (paths.length > 0 && window.electronAPI?.writeFiles) {
        const ok = await window.electronAPI.writeFiles(paths);
        if (ok) {
          setCopiedIds(targets.map((c) => c.id));
          window.setTimeout(() => {
            slideOutAndHide();
          }, 140);
          return;
        }
      }
      const joinedText = targets
        .map((c) =>
          c.kind === 'text'
            ? c.content
            : c.media?.localPath || c.media?.fileName || c.content,
        )
        .join('\n\n');
      if (window.electronAPI) {
        await window.electronAPI.writeClipboard(joinedText);
      }
      setCopiedIds(targets.map((c) => c.id));
      window.setTimeout(() => {
        slideOutAndHide();
      }, 140);
    },
    [handlePickClip, slideOutAndHide],
  );

  const handleDeleteTargets = useCallback(async (targets: ClipItem[]) => {
    if (targets.length === 0) return;
    if (window.electronAPI) {
      for (const clip of targets) {
        if (clip.media?.localPath) {
          await window.electronAPI.deleteMedia(clip.media.localPath);
        }
      }
      const idList = targets.map((c) => c.id);
      if (window.electronAPI.patchClips) {
        void window.electronAPI.patchClips({ ids: idList, deleted: true });
      }
    }
    const deletedIds = new Set(targets.map((c) => c.id));
    setClips((prev) => prev.filter((c) => !deletedIds.has(c.id)));
    setSelectedIds((prev) => prev.filter((id) => !deletedIds.has(id)));
    setSelectedIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const handleTogglePinTargets = useCallback((targets: ClipItem[]) => {
    if (targets.length === 0) return;
    const allPinned = targets.every((c) => Boolean(c.pinned));
    const nextPinned = !allPinned;
    const idList = targets.map((c) => c.id);
    const idSet = new Set(idList);
    if (window.electronAPI?.patchClips) {
      void window.electronAPI.patchClips({ ids: idList, pinned: nextPinned });
    }
    setClips((prev) =>
      prev.map((c) => (idSet.has(c.id) ? { ...c, pinned: nextPinned } : c)),
    );
  }, []);

  const handleClipClick = useCallback(
    (
      clip: ClipItem,
      idx: number,
      e?: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean },
    ) => {
      const isMeta = Boolean(e?.metaKey || e?.ctrlKey);
      const isShift = Boolean(e?.shiftKey);

      if (isShift && filtered.length > 0) {
        const anchorId = activeClip?.id ?? clip.id;
        const startIdx = filtered.findIndex((c) => c.id === anchorId);
        const endIdx = idx;
        if (startIdx !== -1 && endIdx !== -1) {
          const [lo, hi] =
            startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          const rangeIds = filtered.slice(lo, hi + 1).map((c) => c.id);
          setSelectedIds((prev) =>
            isMeta ? Array.from(new Set([...prev, ...rangeIds])) : rangeIds,
          );
          setSelectedIndex(idx);
          return;
        }
      }

      if (isMeta) {
        setSelectedIds((prev) => {
          const base =
            prev.length > 0 ? prev : activeClip ? [activeClip.id] : [];
          if (base.includes(clip.id)) {
            return base.filter((id) => id !== clip.id);
          }
          return [...base, clip.id];
        });
        setSelectedIndex(idx);
        return;
      }

      void handlePickClip(clip);
    },
    [filtered, activeClip, handlePickClip],
  );

  const showDropStatus = useCallback((msg: string) => {
    setDropStatus(msg);
    if (dropStatusTimerRef.current !== null) {
      window.clearTimeout(dropStatusTimerRef.current);
    }
    dropStatusTimerRef.current = window.setTimeout(() => {
      setDropStatus(null);
    }, 2200);
  }, []);

  const persistDrawerClips = useCallback((nextClips: ClipItem[]) => {
    if (window.electronAPI?.saveClips) {
      void window.electronAPI.saveClips(JSON.stringify(nextClips));
      return;
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextClips));
    } catch {
      // Ignore storage errors
    }
  }, []);

  const handleDrawerDrop = useCallback(
    async (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (isInternalDragRef.current) {
        isInternalDragRef.current = false;
        return;
      }

      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length > 0) {
        const newItems: ClipItem[] = [];
        let skipped = 0;

        for (const file of files) {
          if (file.size >= MAX_CAPTURE_BYTES) {
            skipped += 1;
            continue;
          }
          const mimeType = inferImageMimeFromName(file.name || '', file.type);
          const isImage = mimeType.startsWith('image/');
          const fileName =
            file.name ||
            (isImage ? `dropped-image-${Date.now()}.png` : `file-${Date.now()}`);
          const ext = fileName.includes('.')
            ? fileName.split('.').pop()?.toLowerCase()
            : undefined;
          const kind = isImage ? 'image' : 'file';

          if (window.electronAPI?.isElectron && window.electronAPI.saveMedia) {
            const buffer = await file.arrayBuffer();
            const saved = await window.electronAPI.saveMedia({
              fileName,
              mimeType,
              bytes: Array.from(new Uint8Array(buffer)),
            });
            newItems.push({
              id: crypto.randomUUID(),
              kind,
              content: fileName,
              category: kind,
              tags: ext ? [kind, ext] : [kind],
              isSensitive: false,
              privacyReason: null,
              maskedPreview: fileName,
              aiBlocked: false,
              createdAt: new Date().toISOString(),
              media: {
                fileName,
                mimeType,
                sizeBytes: saved.sizeBytes,
                localPath: saved.localPath,
                dataUrl: saved.dataUrl,
                width: saved.width,
                height: saved.height,
              },
            });
          } else {
            const dataUrl = isImage ? await readFileAsDataUrl(file) : undefined;
            newItems.push({
              id: crypto.randomUUID(),
              kind,
              content: fileName,
              category: kind,
              tags: ext ? [kind, ext] : [kind],
              isSensitive: false,
              privacyReason: null,
              maskedPreview: fileName,
              aiBlocked: false,
              createdAt: new Date().toISOString(),
              media: {
                fileName,
                mimeType,
                sizeBytes: file.size,
                dataUrl,
              },
            });
          }
        }

        if (newItems.length > 0) {
          setClips((prev) => {
            const next = [...newItems, ...prev];
            persistDrawerClips(next);
            return next;
          });
          setSelectedIndex(0);
          setSelectedIds(newItems.map((c) => c.id));
          showDropStatus(
            skipped > 0
              ? `Saved ${newItems.length} (skipped ${skipped} ≥ 50 MB)`
              : newItems.length === 1
                ? `Saved ${newItems[0].media?.fileName ?? 'item'}`
                : `Saved ${newItems.length} items`,
          );
        } else if (skipped > 0) {
          showDropStatus(`Skipped ${skipped} file${skipped === 1 ? '' : 's'} ≥ 50 MB`);
        }
        return;
      }

      const droppedText =
        e.dataTransfer.getData('text/plain') ||
        e.dataTransfer.getData('text/uri-list');
      if (droppedText && droppedText.trim()) {
        if (new Blob([droppedText]).size >= MAX_CAPTURE_BYTES) {
          showDropStatus('Skipped clip ≥ 50 MB');
          return;
        }
        const privacy = scanWithPrivacyGuard(droppedText);
        const { category, tags } = classifyLocally(
          droppedText,
          privacy.isSensitive,
        );
        const newItem: ClipItem = {
          id: crypto.randomUUID(),
          kind: 'text',
          content: droppedText,
          category,
          tags,
          isSensitive: privacy.isSensitive,
          privacyReason: privacy.reason,
          maskedPreview: privacy.maskedPreview,
          aiBlocked: privacy.isSensitive,
          createdAt: new Date().toISOString(),
        };
        setClips((prev) => {
          const deduped = prev.filter((item) => item.content !== droppedText);
          const next = [newItem, ...deduped];
          persistDrawerClips(next);
          return next;
        });
        setSelectedIndex(0);
        setSelectedIds([newItem.id]);
        showDropStatus('Saved dropped clip');
      }
    },
    [persistDrawerClips, showDropStatus],
  );

  const startNativeDrag = useCallback(
    (clip: ClipItem, el: HTMLElement) => {
      if (!window.electronAPI?.isElectron || !window.electronAPI.startDrag) {
        return;
      }
      isInternalDragRef.current = true;
      const activeBatch =
        multiSelectedClips.length > 1 &&
        multiSelectedClips.some((c) => c.id === clip.id)
          ? multiSelectedClips
          : null;

      const custom = customCategories.find((c) => c.id === clip.category);
      const baseType = custom?.baseType ?? clip.category;
      const isUrl =
        baseType === 'url' || /^https?:\/\//i.test(clip.content.trim());

      const runNativeDrag = (
        payload: Parameters<
          NonNullable<NonNullable<typeof window.electronAPI>['startDrag']>
        >[0],
      ) => {
        void window.electronAPI?.setDrawerDragging?.(true);
        void window.electronAPI
          ?.startDrag?.(payload, () => {
            isInternalDragRef.current = false;
            void window.electronAPI?.setDrawerDragging?.(false);
          })
          .catch((err) => {
            isInternalDragRef.current = false;
            void window.electronAPI?.setDrawerDragging?.(false);
            showDropStatus(err instanceof Error ? err.message : 'Drag failed');
          });
      };

      if (activeBatch) {
        const localPaths = activeBatch
          .map((c) => c.media?.localPath)
          .filter((p): p is string => Boolean(p));
        if (localPaths.length > 0) {
          const icon = isImageClip(clip)
            ? getMiniDragIcon(clip.id, el)
            : MINI_DRAG_ICON_DATA_URL;
          runNativeDrag({
            item: localPaths,
            icon,
            mode: 'copy',
          });
          return;
        }
        const joinedText = activeBatch
          .map((c) =>
            c.kind === 'text'
              ? c.content
              : c.media?.localPath || c.media?.fileName || c.content,
          )
          .join('\n\n');
        runNativeDrag({
          item: {
            data: { 'public.utf8-plain-text': joinedText },
            types: ['public.utf8-plain-text'],
          },
          icon: MINI_DRAG_ICON_DATA_URL,
          mode: 'copy',
        });
        return;
      }

      if (clip.kind === 'text') {
        const data: Record<string, string> = {
          'public.utf8-plain-text': clip.content,
        };
        const types = ['public.utf8-plain-text'];
        if (isUrl) {
          data['public.url'] = clip.content.trim();
          types.unshift('public.url');
        }
        runNativeDrag({
          item: { data, types },
          icon: MINI_DRAG_ICON_DATA_URL,
          mode: 'copy',
        });
        return;
      }

      if (clip.media?.localPath) {
        const icon = isImageClip(clip)
          ? getMiniDragIcon(clip.id, el)
          : MINI_DRAG_ICON_DATA_URL;
        runNativeDrag({
          item: [clip.media.localPath],
          icon,
          mode: 'copy',
        });
      } else {
        void window.electronAPI?.setDrawerDragging?.(false);
        showDropStatus('File path missing for drag');
      }
    },
    [customCategories, multiSelectedClips, showDropStatus],
  );

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const pending = pointerDragRef.current;
      if (!pending) return;
      if ((e.buttons & 1) === 0) {
        pointerDragRef.current = null;
        void window.electronAPI?.setDrawerDragging?.(false);
        return;
      }
      if (Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY) >= 10) {
        pointerDragRef.current = null;
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 300);
        startNativeDrag(pending.clip, pending.el);
      }
    };
    const clearPending = () => {
      if (pointerDragRef.current) {
        pointerDragRef.current = null;
        void window.electronAPI?.setDrawerDragging?.(false);
      }
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', clearPending);
    window.addEventListener('pointercancel', clearPending);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', clearPending);
      window.removeEventListener('pointercancel', clearPending);
    };
  }, [startNativeDrag]);

  const handleDragStart = useCallback(
    (e: DragEvent<HTMLElement>, clip: ClipItem) => {
      e.stopPropagation();
      isInternalDragRef.current = true;
      const activeBatch =
        multiSelectedClips.length > 1 &&
        multiSelectedClips.some((c) => c.id === clip.id)
          ? multiSelectedClips
          : null;

      const custom = customCategories.find((c) => c.id === clip.category);
      const baseType = custom?.baseType ?? clip.category;
      const isUrl =
        baseType === 'url' || /^https?:\/\//i.test(clip.content.trim());

      if (window.electronAPI?.isElectron && window.electronAPI.startDrag) {
        e.preventDefault();
        startNativeDrag(clip, e.currentTarget);
        return;
      }

      e.dataTransfer.effectAllowed = 'copy';
      if (activeBatch) {
        const joinedText = activeBatch
          .map((c) =>
            c.kind === 'text'
              ? c.content
              : c.media?.localPath || c.media?.fileName || c.content,
          )
          .join('\n\n');
        e.dataTransfer.setData('text/plain', joinedText);
        return;
      }
      if (clip.kind === 'text') {
        e.dataTransfer.setData('text/plain', clip.content);
        if (isUrl) {
          e.dataTransfer.setData('text/uri-list', clip.content.trim());
        }
        return;
      }
      if (clip.media?.localPath) {
        const fileUrl = `file://${encodeURI(clip.media.localPath)}`;
        e.dataTransfer.setData('text/uri-list', fileUrl);
        e.dataTransfer.setData('text/plain', clip.media.localPath);
        if (
          clip.kind === 'image' &&
          clip.media.dataUrl &&
          /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(
            clip.media.dataUrl,
          )
        ) {
          const safeAlt = clip.media.fileName
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
          e.dataTransfer.setData(
            'text/html',
            `<img src="${clip.media.dataUrl}" alt="${safeAlt}" />`,
          );
        }
      }
    },
    [customCategories, multiSelectedClips, startNativeDrag],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLInputElement | null;
      const isTypingInSearch = activeEl === searchRef.current;
      const hasSearchTextSelection =
        isTypingInSearch &&
        activeEl &&
        activeEl.selectionStart !== null &&
        activeEl.selectionEnd !== null &&
        activeEl.selectionEnd > activeEl.selectionStart;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        if (isTypingInSearch && query.length > 0) {
          return;
        }
        if (filtered.length > 0) {
          e.preventDefault();
          setSelectedIds(filtered.map((c) => c.id));
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        if (hasSearchTextSelection) return;
        const pageSelection = window.getSelection()?.toString();
        if (pageSelection) return;
        if (multiSelectedClips.length > 0) {
          e.preventDefault();
          void handlePickMultiple(multiSelectedClips);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'x') {
        if (hasSearchTextSelection) return;
        if (multiSelectedClips.length > 0) {
          e.preventDefault();
          void handleDeleteTargets(multiSelectedClips);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
        if (multiSelectedClips.length > 0) {
          e.preventDefault();
          handleTogglePinTargets(multiSelectedClips);
        }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        if (folderMenuOpen) {
          setFolderMenuOpen(false);
          return;
        }
        if (isMultiSelectActive || selectedIds.length > 0) {
          setSelectedIds([]);
          return;
        }
        if (query) {
          setQuery('');
          setSelectedIndex(0);
          return;
        }
        slideOutAndHide();
        return;
      }

      if (filtered.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        scrollByKeyboardRef.current = true;
        const nextIdx = (selectedIndex + 1) % filtered.length;
        setSelectedIndex(nextIdx);
        setSelectedIds([filtered[nextIdx].id]);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        scrollByKeyboardRef.current = true;
        const prevIdx = (selectedIndex - 1 + filtered.length) % filtered.length;
        setSelectedIndex(prevIdx);
        setSelectedIds([filtered[prevIdx].id]);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (isMultiSelectActive) {
          void handlePickMultiple(multiSelectedClips);
        } else {
          const target = filtered[selectedIndex] ?? filtered[0];
          if (target) void handlePickClip(target);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    filtered,
    selectedIndex,
    selectedIds,
    multiSelectedClips,
    isMultiSelectActive,
    query,
    folderMenuOpen,
    handlePickClip,
    handlePickMultiple,
    handleDeleteTargets,
    handleTogglePinTargets,
    slideOutAndHide,
  ]);

  useEffect(() => {
    if (!scrollByKeyboardRef.current) return;
    scrollByKeyboardRef.current = false;
    const el = clipListRef.current?.querySelector<HTMLElement>(
      `[data-clip-idx="${selectedIndex}"]`,
    );
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  return (
    <div
      className="h-screen w-screen overflow-hidden bg-transparent p-2"
      onDragOver={(e) => {
        if (isInternalDragRef.current) return;
        const types = Array.from(e.dataTransfer.types ?? []);
        if (
          !types.includes('Files') &&
          !types.includes('text/plain') &&
          !types.includes('text/uri-list')
        ) {
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDragging(false);
        }
      }}
      onDrop={(e) => void handleDrawerDrop(e)}
    >
      <div
        ref={panelRef}
        className="relative flex h-full w-full flex-col border-2 border-[#2C3038] bg-[#F5F3EE] text-[#1E293B] shadow-[4px_4px_0_#2C3038]"
      >
        {isDragging && (
          <div className="pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center bg-[#F5F3EE]/90 p-4">
            <div className="border-2 border-[#2C3038] bg-[#F3E8B8] px-5 py-4 text-center shadow-[4px_4px_0_#2C3038]">
              <Upload
                className="mx-auto mb-2 h-6 w-6 text-[#1E293B]"
                aria-hidden="true"
              />
              <p className="text-xs font-bold uppercase text-[#1E293B]">
                Drop files, images, or text
              </p>
              <p className="mt-0.5 text-[10px] font-medium text-[#475569]">
                Saved locally to Clipture
              </p>
            </div>
          </div>
        )}
        {/* Header */}
        <div className="relative flex items-center gap-1.5 border-b-2 border-[#2C3038] bg-[#EAE6DC] px-2.5 py-2">
          <img
            src={appIcon}
            alt="Clipture"
            className="h-5 w-5 shrink-0 object-contain"
          />
          <span className="shrink-0 text-[11px] font-bold uppercase tracking-tight">
            Quick Clips
          </span>
          <kbd className="shrink-0 border-2 border-[#2C3038] bg-[#F3E8B8] px-1.5 py-0.5 text-[10px] font-bold">
            {drawerShortcutLabel}
          </kbd>

          {/* Custom Folder Selector (fills space up to X button) */}
          <div ref={folderMenuRef} className="relative min-w-0 flex-1">
            <button
              type="button"
              onClick={() => setFolderMenuOpen((v) => !v)}
              aria-expanded={folderMenuOpen}
              aria-label="Select Clipture folders"
              title={folderButtonTitle}
              className={`nb-press flex w-full items-center justify-between gap-1 px-1.5 py-0.5 text-[10px] uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] ${
                selectedFolders.length > 0
                  ? 'bg-[#F3E8B8] hover:bg-[#F3E8B8]'
                  : 'bg-[#FCFBF8] hover:bg-[#F3E8B8]'
              }`}
            >
              <span className="flex min-w-0 items-center gap-1">
                <Folder className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{folderButtonLabel}</span>
              </span>
              <ChevronDown
                className={`h-3 w-3 shrink-0 transition-transform ${
                  folderMenuOpen ? 'rotate-180' : ''
                }`}
                aria-hidden="true"
              />
            </button>

            {folderMenuOpen && (
              <div className="absolute right-0 top-full z-30 mt-1.5 max-h-60 w-48 overflow-y-auto border-2 border-[#2C3038] bg-[#FCFBF8] p-1.5 shadow-[4px_4px_0_#2C3038]">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedFolders([]);
                    setSelectedIndex(0);
                    setFolderMenuOpen(false);
                  }}
                  className={`flex w-full items-center justify-between border-2 border-[#2C3038] px-2 py-1 text-left text-[10px] font-bold uppercase ${
                    selectedFolders.length === 0
                      ? 'bg-[#1E293B] text-[#FCFBF8]'
                      : 'bg-[#F5F3EE] text-[#1E293B] hover:bg-[#F3E8B8]'
                  }`}
                >
                  <span>All Folders</span>
                  {selectedFolders.length === 0 && (
                    <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                  )}
                </button>

                <div className="mt-1 flex flex-col gap-1">
                  {availableFolders.map((folder) => {
                    const isChecked = activeFolderSet.has(folder.id);
                    return (
                      <div
                        key={folder.id}
                        className={`flex items-center gap-1 border-2 border-[#2C3038] ${
                          isChecked
                            ? 'bg-[#F3E8B8]'
                            : 'bg-[#FCFBF8] hover:bg-[#EAE6DC]/70'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedFolders([folder.id]);
                            setSelectedIndex(0);
                            setFolderMenuOpen(false);
                          }}
                          className="min-w-0 flex-1 truncate px-2 py-1 text-left text-[10px] font-bold uppercase text-[#1E293B]"
                        >
                          {folder.label}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedFolders((prev) =>
                              prev.includes(folder.id)
                                ? prev.filter((id) => id !== folder.id)
                                : [...prev, folder.id],
                            );
                            setSelectedIndex(0);
                          }}
                          aria-label={`Toggle ${folder.label}`}
                          aria-pressed={isChecked}
                          title="Toggle multi-folder selection"
                          className={`mr-1 flex h-4 w-4 shrink-0 items-center justify-center border border-[#2C3038] ${
                            isChecked
                              ? 'bg-[#1E293B] text-[#FCFBF8]'
                              : 'bg-[#FCFBF8] text-transparent hover:bg-[#F3E8B8]'
                          }`}
                        >
                          <Check className="h-2.5 w-2.5" aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={slideOutAndHide}
            aria-label="Close quick drawer"
            className="nb-press shrink-0 bg-[#FCFBF8] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#F4C7C3]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Search */}
        <div className="border-b-2 border-[#2C3038] bg-[#F5F3EE] p-2.5">
          <div className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[#475569]"
              aria-hidden="true"
            />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelectedIndex(0);
              }}
              placeholder="Search clips or drop files..."
              className="w-full border-2 border-[#2C3038] bg-[#FCFBF8] py-1.5 pl-8 pr-2.5 text-xs font-medium text-[#1E293B] shadow-[2px_2px_0_#2C3038] placeholder:text-[#64748B]"
            />
          </div>
        </div>

        {/* Clips List */}
        <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
          {filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center border-2 border-dashed border-[#2C3038] bg-[#FCFBF8] p-4 text-center text-xs font-bold uppercase text-[#475569]">
              No matching clips
            </div>
          ) : (
            <ul ref={clipListRef} className="flex flex-col gap-2">
              {filtered.map((clip, idx) => {
                const isSelected = idx === selectedIndex;
                const isMultiSelected =
                  isMultiSelectActive &&
                  multiSelectedClips.some((c) => c.id === clip.id);
                const isHighlighted = isSelected || isMultiSelected;
                const secret = isSecret(clip);
                const isCopied = copiedIds.includes(clip.id);
                const masked = clip.isSensitive
                  ? clip.maskedPreview
                  : maskNonApiSecretText(clip.content);
                const textPreview = (secret ? masked : clip.content)
                  .replace(/\s+/g, ' ')
                  .trim();

                return (
                  <li key={clip.id} data-clip-idx={idx} className="shrink-0">
                    <div
                      role="button"
                      tabIndex={0}
                      draggable={!window.electronAPI?.isElectron}
                      onPointerDown={(e) => {
                        if (
                          e.button === 0 &&
                          !e.metaKey &&
                          !e.ctrlKey &&
                          !e.shiftKey &&
                          window.electronAPI?.isElectron &&
                          window.electronAPI.startDrag
                        ) {
                          void window.electronAPI.setDrawerDragging?.(true);
                          pointerDragRef.current = {
                            clip,
                            el: e.currentTarget,
                            startX: e.clientX,
                            startY: e.clientY,
                          };
                        }
                      }}
                      onDragStart={(e) => handleDragStart(e, clip)}
                      onDragEnd={() => {
                        isInternalDragRef.current = false;
                      }}
                      onClick={(e) => {
                        if (suppressNextClickRef.current) {
                          suppressNextClickRef.current = false;
                          return;
                        }
                        handleClipClick(clip, idx, e);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          if (isMultiSelectActive) {
                            void handlePickMultiple(multiSelectedClips);
                          } else {
                            void handlePickClip(clip);
                          }
                        }
                      }}
                      onMouseEnter={() => {
                        if (!isMultiSelectActive && selectedIds.length === 0) {
                          setSelectedIndex(idx);
                        }
                      }}
                      aria-selected={isHighlighted}
                      className={`nb-press flex h-[76px] w-full cursor-grab select-none flex-col justify-between overflow-hidden p-2.5 text-left font-normal active:cursor-grabbing ${
                        isCopied
                          ? 'bg-[#CBE4D3] shadow-[3px_3px_0_#2C3038]'
                          : isHighlighted
                            ? 'bg-[#F3E8B8] shadow-[3px_3px_0_#2C3038]'
                            : 'bg-[#FCFBF8] hover:bg-[#EAE6DC]/70'
                      }`}
                    >
                      <div className="flex w-full shrink-0 items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {isMultiSelectActive && isHighlighted && (
                            <span
                              className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center border border-[#2C3038] bg-[#1E293B] text-[#FCFBF8]"
                              aria-hidden="true"
                            >
                              <Check className="h-2.5 w-2.5" />
                            </span>
                          )}
                          <span className="shrink-0 border border-[#2C3038] bg-[#EAE6DC] px-1.5 py-0.5 text-[9px] font-bold uppercase text-[#1E293B]">
                            {getCategoryLabel(clip.category)}
                          </span>
                          {clip.title && (
                            <span className="truncate text-[11px] font-bold text-[#1E293B]">
                              {clip.title}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1 text-[10px] font-bold text-[#475569]">
                          {isCopied ? (
                            <span className="inline-flex items-center gap-0.5 text-[#1E293B]">
                              <Check className="h-3 w-3" aria-hidden="true" />
                              Copied
                            </span>
                          ) : (
                            <>
                              {clip.pinned && (
                                <Pin className="h-2.5 w-2.5" aria-hidden="true" />
                              )}
                              <span>{formatRelativeTime(clip.createdAt)}</span>
                            </>
                          )}
                        </div>
                      </div>

                      {secret && clip.kind !== 'text' ? (
                        <div className="flex items-center gap-1.5 font-mono text-[11px] font-bold text-[#1E293B]">
                          <KeyRound className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">•••••••••••• · Hidden Secret</span>
                        </div>
                      ) : isImageClip(clip) && clip.media?.dataUrl ? (
                        <div className="flex min-w-0 items-center gap-2">
                          <img
                            src={clip.media.dataUrl}
                            alt={clip.media.fileName}
                            draggable={false}
                            className="h-8 w-10 shrink-0 border border-[#2C3038] object-cover"
                          />
                          <span className="truncate text-[11px] font-bold text-[#1E293B]">
                            {clip.media.fileName}
                          </span>
                        </div>
                      ) : clip.kind === 'file' && clip.media ? (
                        <div className="flex min-w-0 items-center gap-2">
                          <FileIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span className="truncate text-[11px] font-bold text-[#1E293B]">
                            {clip.media.fileName}
                          </span>
                        </div>
                      ) : (
                        <p className="line-clamp-2 w-full break-all font-mono text-[11px] leading-snug text-[#1E293B]">
                          {textPreview}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t-2 border-[#2C3038] bg-[#EAE6DC] px-3 py-1.5 text-[10px] font-bold text-[#475569]">
          <span className="truncate">
            {dropStatus
              ? dropStatus
              : isMultiSelectActive
                ? `${multiSelectedClips.length} selected · ↵ Copy & Close`
                : '↑↓ Select · ⌘Click Multi · Drop Files'}
          </span>
          {isMultiSelectActive ? (
            <button
              type="button"
              onClick={() => void handlePickMultiple(multiSelectedClips)}
              className="nb-press shrink-0 bg-[#F3E8B8] px-2 py-0.5 text-[10px] font-bold uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
            >
              Copy ({multiSelectedClips.length})
            </button>
          ) : (
            <span className="shrink-0">Esc Close</span>
          )}
        </div>
      </div>
    </div>
  );
}
