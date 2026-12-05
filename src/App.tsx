import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  File as FileIcon,
  FileText,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Monitor,
  Moon,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Tag,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import appIcon from './assets/icon.png';
import { useClipboardAdapter } from './hooks/useClipboardAdapter';
import { getMiniDragIcon, MINI_DRAG_ICON_DATA_URL } from './lib/drag-icon';
import { classifyLocally } from './lib/local-classifier';
import { ensureClipsLocalPaths } from './lib/media-materialize';
import { maskNonApiSecretText, scanWithPrivacyGuard } from './lib/privacy-guard';
import {
  CODE_TOKEN_CLASSES,
  tokenizeCodeLine,
} from './lib/syntax-highlight';
import type {
  BuiltinClipCategory,
  ClipCategory,
  ClipItem,
  IncomingMediaPayload,
} from './types/clip';

const STORAGE_KEY = 'ai-clipper:clips:v1';
const SOUND_STORAGE_KEY = 'ai-clipper:sound:v1';
const CUSTOM_CATEGORIES_KEY = 'ai-clipper:custom-categories:v1';
const HIDDEN_BUILTINS_KEY = 'ai-clipper:hidden-builtins:v1';
const CATEGORY_ORDER_KEY = 'ai-clipper:category-order:v1';
const SKIP_DELETE_CONFIRM_KEY = 'ai-clipper:skip-delete-confirm:v1';
const CODE_THEME_KEY = 'ai-clipper:code-theme:v1';
const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024;

interface CustomCategory {
  id: string;
  label: string;
  badgeClass: string;
  baseType?: BuiltinClipCategory;
}

const CUSTOM_BADGE_PALETTE = [
  'bg-[#CBDDF0] text-[#1E293B] border-2 border-[#2C3038]',
  'bg-[#CBE4D3] text-[#1E293B] border-2 border-[#2C3038]',
  'bg-[#F3E8B8] text-[#1E293B] border-2 border-[#2C3038]',
  'bg-[#F4C7C3] text-[#1E293B] border-2 border-[#2C3038]',
  'bg-[#EAE6DC] text-[#1E293B] border-2 border-[#2C3038]',
];

const BUILTIN_CATEGORIES: BuiltinClipCategory[] = [
  'image',
  'file',
  'code',
  'error',
  'url',
  'secret',
  'note',
];

function playClipSound() {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(990, now + 0.055);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.095);
    osc.onended = () => {
      void ctx.close();
    };
  } catch {
    // Ignore audio errors if blocked by browser autoplay policy
  }
}

const CATEGORY_META: Record<
  BuiltinClipCategory,
  { label: string; badgeClass: string }
> = {
  code: {
    label: 'Code',
    badgeClass: 'bg-[#CBDDF0] text-[#1E293B] border-2 border-[#2C3038]',
  },
  url: {
    label: 'URL',
    badgeClass: 'bg-[#CBE4D3] text-[#1E293B] border-2 border-[#2C3038]',
  },
  error: {
    label: 'Error Log',
    badgeClass: 'bg-[#F3E8B8] text-[#1E293B] border-2 border-[#2C3038]',
  },
  secret: {
    label: 'Secret',
    badgeClass: 'bg-[#F4C7C3] text-[#1E293B] border-2 border-[#2C3038]',
  },
  image: {
    label: 'Image',
    badgeClass: 'bg-[#F3E8B8] text-[#1E293B] border-2 border-[#2C3038]',
  },
  file: {
    label: 'File',
    badgeClass: 'bg-[#FCFBF8] text-[#1E293B] border-2 border-[#2C3038]',
  },
  note: {
    label: 'Note',
    badgeClass: 'bg-[#EAE6DC] text-[#1E293B] border-2 border-[#2C3038]',
  },
};

function getCategoryBaseType(
  category: ClipCategory,
  customCategories: CustomCategory[],
): BuiltinClipCategory {
  if (category in CATEGORY_META) {
    return category as BuiltinClipCategory;
  }
  const custom = customCategories.find((c) => c.id === category);
  return custom?.baseType ?? 'note';
}

function isClipSecret(
  clip: ClipItem,
  customCategories: CustomCategory[],
): boolean {
  return (
    clip.isSensitive ||
    getCategoryBaseType(clip.category, customCategories) === 'secret'
  );
}

function getClipMaskedDisplay(clip: ClipItem): string {
  if (clip.isSensitive) return clip.maskedPreview;
  return maskNonApiSecretText(clip.content);
}

function handleClipDragStart(
  e: DragEvent<HTMLElement>,
  clip: ClipItem,
  customCategories: CustomCategory[],
  multiClips?: ClipItem[],
) {
  e.stopPropagation();
  const activeBatch =
    multiClips && multiClips.length > 1 && multiClips.some((c) => c.id === clip.id)
      ? multiClips
      : null;

  if (window.electronAPI?.isElectron && window.electronAPI.startDrag) {
    e.preventDefault();
    if (activeBatch) {
      const localPaths = activeBatch
        .map((c) => c.media?.localPath)
        .filter((p): p is string => Boolean(p));
      if (localPaths.length > 0 && localPaths.length === activeBatch.length) {
        void window.electronAPI.startDrag({
          item: localPaths,
          icon: MINI_DRAG_ICON_DATA_URL,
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
      void window.electronAPI.startDrag({
        item: {
          data: { 'public.utf8-plain-text': joinedText },
          types: ['public.utf8-plain-text'],
        },
        icon: MINI_DRAG_ICON_DATA_URL,
        mode: 'copy',
      });
      return;
    }

    const baseType = getCategoryBaseType(clip.category, customCategories);
    const isUrl =
      baseType === 'url' || /^https?:\/\//i.test(clip.content.trim());

    if (clip.kind === 'text') {
      const data: Record<string, string> = {
        'public.utf8-plain-text': clip.content,
      };
      const types = ['public.utf8-plain-text'];
      if (isUrl) {
        data['public.url'] = clip.content.trim();
        types.unshift('public.url');
      }
      void window.electronAPI.startDrag({
        item: { data, types },
        icon: MINI_DRAG_ICON_DATA_URL,
        mode: 'copy',
      });
      return;
    }

    if (clip.media?.localPath) {
      const isImg =
        clip.kind === 'image' ||
        Boolean(clip.media.mimeType?.startsWith('image/')) ||
        /\.(png|jpe?g|jpag|webp|gif|bmp|svg|avif|heic|ico|tiff?)$/i.test(
          clip.media.fileName || clip.media.localPath,
        );
      const icon = isImg
        ? getMiniDragIcon(clip.id, e.currentTarget)
        : MINI_DRAG_ICON_DATA_URL;
      void window.electronAPI.startDrag({
        item: [clip.media.localPath],
        icon,
        mode: 'copy',
      });
      return;
    }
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
    const baseType = getCategoryBaseType(clip.category, customCategories);
    if (baseType === 'url' || /^https?:\/\//i.test(clip.content.trim())) {
      e.dataTransfer.setData('text/uri-list', clip.content.trim());
    }
    return;
  }
  const safeImageDataUrl =
    clip.media?.dataUrl &&
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(
      clip.media.dataUrl,
    )
      ? clip.media.dataUrl
      : null;
  const safeAlt = (clip.media?.fileName ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  if (clip.media?.localPath) {
    const fileUrl = `file://${encodeURI(clip.media.localPath)}`;
    e.dataTransfer.setData('text/uri-list', fileUrl);
    e.dataTransfer.setData('text/plain', clip.media.localPath);
    if (clip.kind === 'image' && safeImageDataUrl) {
      e.dataTransfer.setData(
        'text/html',
        `<img src="${safeImageDataUrl}" alt="${safeAlt}" />`,
      );
    }
    e.dataTransfer.setData(
      'DownloadURL',
      `${clip.media.mimeType}:${clip.media.fileName}:${safeImageDataUrl ?? fileUrl}`,
    );
  } else if (clip.media?.dataUrl) {
    if (clip.kind === 'image' && safeImageDataUrl) {
      e.dataTransfer.setData(
        'text/html',
        `<img src="${safeImageDataUrl}" alt="${safeAlt}" />`,
      );
    }
    e.dataTransfer.setData(
      'DownloadURL',
      `${clip.media.mimeType}:${clip.media.fileName}:${safeImageDataUrl ?? ''}`,
    );
    e.dataTransfer.setData('text/plain', clip.media.fileName);
  }
}

function getCategoryMeta(
  category: ClipCategory,
  customCategories: CustomCategory[],
): { label: string; badgeClass: string } {
  if (category in CATEGORY_META) {
    return CATEGORY_META[category as BuiltinClipCategory];
  }
  const custom = customCategories.find((c) => c.id === category);
  if (custom) {
    const badgeClass = custom.baseType
      ? CATEGORY_META[custom.baseType].badgeClass
      : custom.badgeClass;
    return { label: custom.label, badgeClass };
  }
  return {
    label: category,
    badgeClass: 'bg-[#EAE6DC] text-[#1E293B] border-2 border-[#2C3038]',
  };
}

function CategoryIcon({
  category,
  customCategories = [],
}: {
  category: ClipCategory;
  customCategories?: CustomCategory[];
}) {
  const cls = 'h-3.5 w-3.5 shrink-0';
  const resolved =
    category in CATEGORY_META
      ? category
      : customCategories.find((c) => c.id === category)?.baseType;
  switch (resolved) {
    case 'code':
      return <Code2 className={cls} aria-hidden="true" />;
    case 'url':
      return <Globe className={cls} aria-hidden="true" />;
    case 'error':
      return <AlertTriangle className={cls} aria-hidden="true" />;
    case 'secret':
      return <KeyRound className={cls} aria-hidden="true" />;
    case 'image':
      return <ImageIcon className={cls} aria-hidden="true" />;
    case 'file':
      return <FileIcon className={cls} aria-hidden="true" />;
    case 'note':
      return <FileText className={cls} aria-hidden="true" />;
    default:
      return <Tag className={cls} aria-hidden="true" />;
  }
}

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(
    0,
    Math.floor((Date.now() - new Date(iso).getTime()) / 1000),
  );
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function createInitialSampleClips(): ClipItem[] {
  const samples = [
    `TypeError: Cannot read properties of undefined (reading 'embedding')\n    at searchClips (src/lib/search.ts:42:18)`,
    `const useDebounce = <T,>(value: T, delay = 250) => {\n  const [debounced, setDebounced] = useState(value);\n  return debounced;\n};`,
    `https://supabase.com/docs/guides/ai/vector-columns`,
    `OPENAI_API_KEY=sk-proj-9f8d7a6s5d4f3g2h1j0k9l8m7n6b5v4c`,
  ];

  return samples.map((content, idx) => {
    const privacy = scanWithPrivacyGuard(content);
    const { category, tags } = classifyLocally(content, privacy.isSensitive);
    return {
      id: `sample-${idx}`,
      kind: 'text',
      content,
      category,
      tags,
      isSensitive: privacy.isSensitive,
      privacyReason: privacy.reason,
      maskedPreview: privacy.maskedPreview,
      aiBlocked: privacy.isSensitive,
      createdAt: new Date(Date.now() - idx * 1000 * 60 * 12).toISOString(),
    };
  });
}

function normalizeStoredClips(raw: string): ClipItem[] | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return (parsed as ClipItem[]).map((c) => ({
      ...c,
      kind: c.kind ?? 'text',
      category: (c.category as string) === 'address' ? 'note' : c.category,
    }));
  } catch {
    return null;
  }
}

export function App() {
  const [clips, setClips] = useState<ClipItem[]>(() => {
    if (window.electronAPI?.isElectron) {
      const diskRaw = window.electronAPI.initialClipsJson;
      if (diskRaw) {
        const parsed = normalizeStoredClips(diskRaw);
        if (parsed) return parsed;
      }
    }
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = normalizeStoredClips(saved);
        if (parsed) return parsed;
      }
    } catch {
      // Ignore storage errors
    }
    return createInitialSampleClips();
  });

  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<ClipCategory | 'all'>(
    'all',
  );
  const [selectedId, setSelectedId] = useState<string | null>(
    () => clips[0]?.id ?? null,
  );
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    clips[0]?.id ? [clips[0].id] : [],
  );
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [focusAutoImport, setFocusAutoImport] = useState(true);
  const [autoLaunch, setAutoLaunch] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [actionToast, setActionToast] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [moveClipIds, setMoveClipIds] = useState<string[]>([]);
  const [customCategories, setCustomCategories] = useState<CustomCategory[]>(() => {
    try {
      const saved = localStorage.getItem(CUSTOM_CATEGORIES_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as CustomCategory[];
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // Ignore storage errors
    }
    return [];
  });
  const [isCreatingCategory, setIsCreatingCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [newCategoryBaseType, setNewCategoryBaseType] =
    useState<BuiltinClipCategory>('note');
  const [backupPrompt, setBackupPrompt] = useState<{
    eligible: ClipItem[];
    skipped: ClipItem[];
  } | null>(null);
  const [isDeletingCategory, setIsDeletingCategory] = useState(false);
  const [deleteCategoryTarget, setDeleteCategoryTarget] = useState<{
    id: ClipCategory | 'all';
    label: string;
    isCustom: boolean;
  } | null>(null);
  const [hiddenBuiltins, setHiddenBuiltins] = useState<BuiltinClipCategory[]>(
    () => {
      try {
        const saved = localStorage.getItem(HIDDEN_BUILTINS_KEY);
        if (saved) {
          const parsed = JSON.parse(saved) as BuiltinClipCategory[];
          if (Array.isArray(parsed)) return parsed;
        }
      } catch {
        // Ignore storage errors
      }
      return [];
    },
  );
  const newCategoryInputRef = useRef<HTMLInputElement>(null);
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);
  const [skipDeleteConfirm, setSkipDeleteConfirm] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SKIP_DELETE_CONFIRM_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [deleteClipTargets, setDeleteClipTargets] = useState<ClipItem[] | null>(
    null,
  );
  const [dontRemindDelete, setDontRemindDelete] = useState(false);
  const [shortcutModalOpen, setShortcutModalOpen] = useState(false);
  const [shortcutConfig, setShortcutConfig] = useState({
    toggleShortcut: 'CmdOrCtrl+Shift+V',
    drawerShortcut: 'CmdOrCtrl+Alt+V',
  });
  const [shortcutDraft, setShortcutDraft] = useState({
    toggleShortcut: 'CmdOrCtrl+Shift+V',
    drawerShortcut: 'CmdOrCtrl+Alt+V',
  });
  const [recordingShortcutField, setRecordingShortcutField] = useState<
    'toggleShortcut' | 'drawerShortcut' | null
  >(null);
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  const [codeTheme, setCodeTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem(CODE_THEME_KEY) === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(CODE_THEME_KEY, codeTheme);
    } catch {
      // Ignore storage errors
    }
  }, [codeTheme]);

  useEffect(() => {
    try {
      localStorage.setItem(SKIP_DELETE_CONFIRM_KEY, String(skipDeleteConfirm));
    } catch {
      // Ignore storage errors
    }
  }, [skipDeleteConfirm]);

  useEffect(() => {
    if (editingTitleId) {
      window.setTimeout(() => titleInputRef.current?.focus(), 0);
    }
  }, [editingTitleId]);

  useEffect(() => {
    try {
      localStorage.setItem(HIDDEN_BUILTINS_KEY, JSON.stringify(hiddenBuiltins));
    } catch {
      // Ignore storage errors
    }
  }, [hiddenBuiltins]);

  const visibleBuiltinCategories = useMemo(
    () => BUILTIN_CATEGORIES.filter((id) => !hiddenBuiltins.includes(id)),
    [hiddenBuiltins],
  );
  const [categoryOrder, setCategoryOrder] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(CATEGORY_ORDER_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as string[];
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // Ignore storage errors
    }
    return [...BUILTIN_CATEGORIES];
  });
  const [draggedCategory, setDraggedCategory] = useState<string | null>(null);
  const [dropInsertIndex, setDropInsertIndex] = useState<number | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(CATEGORY_ORDER_KEY, JSON.stringify(categoryOrder));
    } catch {
      // Ignore storage errors
    }
  }, [categoryOrder]);

  const orderedVisibleCategories = useMemo(() => {
    const activeSet = new Set<string>([
      ...visibleBuiltinCategories,
      ...customCategories.map((c) => c.id),
    ]);
    const ordered = categoryOrder.filter((id) => activeSet.has(id));
    for (const id of activeSet) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    return ordered;
  }, [categoryOrder, visibleBuiltinCategories, customCategories]);

  useEffect(() => {
    try {
      localStorage.setItem(
        CUSTOM_CATEGORIES_KEY,
        JSON.stringify(customCategories),
      );
    } catch {
      // Ignore storage errors
    }
  }, [customCategories]);

  useEffect(() => {
    if (isCreatingCategory) {
      window.setTimeout(() => newCategoryInputRef.current?.focus(), 0);
    }
  }, [isCreatingCategory]);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SOUND_STORAGE_KEY) !== 'false';
    } catch {
      return true;
    }
  });
  const soundEnabledRef = useRef(soundEnabled);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
    try {
      localStorage.setItem(SOUND_STORAGE_KEY, String(soundEnabled));
    } catch {
      // Ignore storage errors
    }
  }, [soundEnabled]);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const clipListRef = useRef<HTMLUListElement>(null);
  const scrollClipByKeyboardRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);

  const showActionToast = useCallback((msg: string, ms = 2400) => {
    setActionToast(msg);
    window.setTimeout(() => setActionToast(null), ms);
  }, []);



  const handleNewTextClip = useCallback((rawText: string) => {
    const privacy = scanWithPrivacyGuard(rawText);
    const { category, tags } = classifyLocally(rawText, privacy.isSensitive);

    const newItem: ClipItem = {
      id: crypto.randomUUID(),
      kind: 'text',
      content: rawText,
      category,
      tags,
      isSensitive: privacy.isSensitive,
      privacyReason: privacy.reason,
      maskedPreview: privacy.maskedPreview,
      aiBlocked: privacy.isSensitive,
      createdAt: new Date().toISOString(),
    };

    setClips((prev) => {
      const deduped = prev.filter((item) => item.content !== rawText);
      return [newItem, ...deduped];
    });
    setSelectedId(newItem.id);
    if (soundEnabledRef.current) playClipSound();
  }, []);

  const handleNewMediaClip = useCallback((media: IncomingMediaPayload) => {
    const ext = media.fileName.includes('.')
      ? media.fileName.split('.').pop()?.toLowerCase()
      : undefined;

    const newItem: ClipItem = {
      id: crypto.randomUUID(),
      kind: media.kind,
      content: media.fileName,
      category: media.kind,
      tags: ext ? [media.kind, ext] : [media.kind],
      isSensitive: false,
      privacyReason: null,
      maskedPreview: media.fileName,
      aiBlocked: false,
      createdAt: new Date().toISOString(),
      media: {
        fileName: media.fileName,
        mimeType: media.mimeType,
        sizeBytes: media.sizeBytes,
        localPath: media.localPath,
        dataUrl: media.dataUrl,
        width: media.width,
        height: media.height,
      },
    };

    setClips((prev) => [newItem, ...prev]);
    setSelectedId(newItem.id);
    if (soundEnabledRef.current) playClipSound();
  }, []);

  const {
    isElectron,
    ingestFiles,
    copyToClipboard,
    copyImageToClipboard,
    copyFileToClipboard,
    importFromClipboardNow,
    statusMessage,
  } = useClipboardAdapter({
    onNewTextClip: handleNewTextClip,
    onNewMediaClip: handleNewMediaClip,
    focusAutoImport,
  });

  const hasPreloadedDisk =
    isElectron && window.electronAPI?.initialClipsJson !== undefined;
  const [isDiskReady, setIsDiskReady] = useState(
    !isElectron || hasPreloadedDisk,
  );
  const initialClipsRef = useRef(clips);

  useEffect(() => {
    if (!isElectron || !window.electronAPI?.loadClips) {
      setIsDiskReady(true);
      return;
    }
    if (window.electronAPI.initialClipsJson !== undefined) {
      if (
        window.electronAPI.initialClipsJson === null &&
        window.electronAPI.saveClips
      ) {
        void window.electronAPI.saveClips(
          JSON.stringify(initialClipsRef.current),
        );
      }
      setIsDiskReady(true);
      return;
    }
    let cancelled = false;
    void window.electronAPI
      .loadClips()
      .then((raw) => {
        if (cancelled) return;
        if (raw) {
          const parsed = normalizeStoredClips(raw);
          if (parsed) {
            setClips((current) => {
              const initialIds = new Set(
                initialClipsRef.current.map((c) => c.id),
              );
              const newlyAdded = current.filter((c) => !initialIds.has(c.id));
              if (newlyAdded.length === 0) return parsed;
              const diskIds = new Set(parsed.map((c) => c.id));
              return [
                ...newlyAdded.filter((c) => !diskIds.has(c.id)),
                ...parsed,
              ];
            });
            setSelectedId((prev) => {
              const initialIds = new Set(
                initialClipsRef.current.map((c) => c.id),
              );
              if (prev && !initialIds.has(prev)) return prev;
              return parsed[0]?.id ?? null;
            });
          }
        } else if (window.electronAPI?.saveClips) {
          void window.electronAPI.saveClips(
            JSON.stringify(initialClipsRef.current),
          );
        }
      })
      .catch(() => {
        // Fallback to in-memory/localStorage state if disk read fails
      })
      .finally(() => {
        if (!cancelled) setIsDiskReady(true);
      });

    return () => {
      cancelled = true;
    };
  }, [isElectron]);

  const latestClipsRef = useRef(clips);
  latestClipsRef.current = clips;
  const skipNextFullSaveRef = useRef(false);
  const hasPendingFullSaveRef = useRef(false);
  const lastSavedRawRef = useRef<string | null>(null);

  const persistClipsNow = useCallback(
    (items: ClipItem[]) => {
      hasPendingFullSaveRef.current = false;
      const serialized = JSON.stringify(items);
      if (isElectron && window.electronAPI?.saveClips) {
        if (!isDiskReady) return;
        lastSavedRawRef.current = serialized;
        void window.electronAPI.saveClips(serialized);
        return;
      }
      try {
        localStorage.setItem(STORAGE_KEY, serialized);
      } catch {
        // Ignore quota errors on large media; clips are persisted to clips.json on disk
      }
    },
    [isElectron, isDiskReady],
  );

  useEffect(() => {
    if (!isElectron || !window.electronAPI?.onClipsUpdated) return;
    return window.electronAPI.onClipsUpdated(() => {
      void window.electronAPI?.loadClips?.().then((raw) => {
        if (!raw || raw === lastSavedRawRef.current) return;
        const parsed = normalizeStoredClips(raw);
        if (!parsed) return;
        lastSavedRawRef.current = raw;
        skipNextFullSaveRef.current = true;
        setClips(parsed);
      });
    });
  }, [isElectron]);

  useEffect(() => {
    if (isElectron && !isDiskReady) return;
    if (skipNextFullSaveRef.current) {
      skipNextFullSaveRef.current = false;
      return;
    }
    hasPendingFullSaveRef.current = true;
    const timer = window.setTimeout(() => {
      persistClipsNow(latestClipsRef.current);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [clips, isElectron, isDiskReady, persistClipsNow]);

  useEffect(() => {
    const flush = () => {
      if (hasPendingFullSaveRef.current) {
        persistClipsNow(latestClipsRef.current);
      }
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
    };
  }, [persistClipsNow]);

  const isWindows = isElectron
    ? window.electronAPI?.platform === 'win32'
    : /^win/i.test(navigator.platform || '') ||
      /windows/i.test(navigator.userAgent || '');
  const modPrefix = isWindows ? 'Ctrl+' : '⌘';

  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<
    'idle' | 'checking' | 'available' | 'downloading' | 'up-to-date' | 'error'
  >('idle');
  const [updateInfo, setUpdateInfo] = useState<{
    version: string;
    date?: string;
    body?: string;
  } | null>(null);
  const [appVersion, setAppVersion] = useState('0.3.1');
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const pendingUpdateRef = useRef<Update | null>(null);

  const runUpdateCheck = useCallback(async () => {
    setUpdateStatus('checking');
    setUpdateError(null);
    setUpdateInfo(null);
    setDownloadProgress(null);
    pendingUpdateRef.current = null;
    try {
      if (isElectron) {
        try {
          const ver = await getVersion();
          setAppVersion(ver);
        } catch {
          // Keep fallback version
        }
      }
      const update = await check();
      if (update) {
        pendingUpdateRef.current = update;
        setUpdateInfo({
          version: update.version,
          date: update.date,
          body: update.body,
        });
        setUpdateStatus('available');
      } else {
        setUpdateStatus('up-to-date');
      }
    } catch (err) {
      setUpdateError(
        err instanceof Error
          ? err.message
          : typeof err === 'string'
            ? err
            : 'Could not check for updates',
      );
      setUpdateStatus('error');
    }
  }, [isElectron]);

  const handleInstallUpdate = useCallback(async () => {
    const update = pendingUpdateRef.current;
    if (!update) return;
    setUpdateStatus('downloading');
    setUpdateError(null);
    setDownloadProgress(0);
    let downloaded = 0;
    let total = 0;
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === 'Started') {
          total = event.data.contentLength ?? 0;
          downloaded = 0;
          setDownloadProgress(0);
        } else if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
          if (total > 0) {
            setDownloadProgress(Math.min(100, Math.round((downloaded / total) * 100)));
          }
        } else if (event.event === 'Finished') {
          setDownloadProgress(100);
        }
      });
      await relaunch();
    } catch (err) {
      setUpdateError(
        err instanceof Error
          ? err.message
          : typeof err === 'string'
            ? err
            : 'Failed to install update',
      );
      setUpdateStatus('error');
    }
  }, []);

  useEffect(() => {
    if (!isElectron || !window.electronAPI) return;
    void window.electronAPI.getAutoLaunch().then(setAutoLaunch);
    void window.electronAPI.getShortcuts?.().then((cfg) => {
      if (cfg) {
        setShortcutConfig(cfg);
        setShortcutDraft(cfg);
      }
    });
    const unsubOpen = window.electronAPI.onOpenShortcutSettings?.(() => {
      void window.electronAPI?.getShortcuts?.().then((cfg) => {
        if (cfg) {
          setShortcutConfig(cfg);
          setShortcutDraft(cfg);
        }
      });
      setShortcutError(null);
      setRecordingShortcutField(null);
      setShortcutModalOpen(true);
    });
    const unsubUpdated = window.electronAPI.onShortcutsUpdated?.((cfg) => {
      setShortcutConfig(cfg);
      setShortcutDraft(cfg);
    });
    const unsubUpdater = window.electronAPI.onOpenUpdaterCheck?.(() => {
      setUpdateModalOpen(true);
      void runUpdateCheck();
    });
    return () => {
      unsubOpen?.();
      unsubUpdated?.();
      unsubUpdater?.();
    };
  }, [isElectron, runUpdateCheck]);

  const handleToggleAutoLaunch = useCallback(async () => {
    if (!window.electronAPI) return;
    const next = await window.electronAPI.setAutoLaunch(!autoLaunch);
    setAutoLaunch(next);
  }, [autoLaunch]);

  const filteredClips = useMemo(() => {
    const q = query.trim().toLowerCase();
    return clips
      .filter((clip) => {
        if (activeCategory !== 'all' && clip.category !== activeCategory) {
          return false;
        }
        if (!q) return true;
        const secret = isClipSecret(clip, customCategories);
        const searchable = secret
          ? `${clip.title ?? ''} ${clip.category} ${clip.tags.join(' ')} ${clip.privacyReason ?? ''}`
          : `${clip.title ?? ''} ${clip.content} ${clip.category} ${clip.tags.join(' ')} ${clip.media?.mimeType ?? ''}`;
        return searchable.toLowerCase().includes(q);
      })
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  }, [clips, query, activeCategory, customCategories]);

  const selectedClip = useMemo(
    () =>
      filteredClips.find((c) => c.id === selectedId) ?? filteredClips[0] ?? null,
    [filteredClips, selectedId],
  );

  const multiSelectedClips = useMemo(() => {
    if (selectedIds.length === 0) return selectedClip ? [selectedClip] : [];
    const idSet = new Set(selectedIds);
    return filteredClips.filter((c) => idSet.has(c.id));
  }, [filteredClips, selectedIds, selectedClip]);

  const isMultiSelectActive = multiSelectedClips.length > 1;

  const handleSelectClip = useCallback(
    (
      clipId: string,
      e?: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean },
    ) => {
      const isMeta = Boolean(e?.metaKey || e?.ctrlKey);
      const isShift = Boolean(e?.shiftKey);

      if (isShift && filteredClips.length > 0) {
        const anchorId = selectedClip?.id ?? clipId;
        const startIdx = filteredClips.findIndex((c) => c.id === anchorId);
        const endIdx = filteredClips.findIndex((c) => c.id === clipId);
        if (startIdx !== -1 && endIdx !== -1) {
          const [lo, hi] =
            startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          const rangeIds = filteredClips.slice(lo, hi + 1).map((c) => c.id);
          setSelectedIds((prev) => {
            if (isMeta) {
              return Array.from(new Set([...prev, ...rangeIds]));
            }
            return rangeIds;
          });
          setSelectedId(clipId);
          return;
        }
      }

      if (isMeta) {
        setSelectedIds((prev) => {
          const base =
            prev.length > 0 ? prev : selectedClip ? [selectedClip.id] : [];
          if (base.includes(clipId)) {
            const next = base.filter((id) => id !== clipId);
            if (selectedId === clipId) {
              setSelectedId(next[next.length - 1] ?? null);
            }
            return next;
          }
          setSelectedId(clipId);
          return [...base, clipId];
        });
        return;
      }

      setSelectedId(clipId);
      setSelectedIds([clipId]);
    },
    [filteredClips, selectedClip, selectedId],
  );

  const handleCopyItem = useCallback(
    async (clip: ClipItem) => {
      if (clip.kind === 'image') {
        await copyImageToClipboard(clip.media?.localPath, clip.media?.dataUrl);
      } else if (clip.kind === 'file') {
        await copyFileToClipboard(clip.media?.localPath);
      } else {
        await copyToClipboard(clip.content);
      }
      setCopiedId(clip.id);
      window.setTimeout(() => setCopiedId(null), 1400);
    },
    [copyFileToClipboard, copyImageToClipboard, copyToClipboard],
  );

  const handleCopyMultiple = useCallback(
    async (targets: ClipItem[]) => {
      if (targets.length === 0) return;
      if (targets.length === 1) {
        await handleCopyItem(targets[0]);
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
          showActionToast(`Copied ${paths.length} files`);
          return;
        }
      }
      const text = targets
        .map((c) =>
          c.kind === 'text'
            ? c.content
            : c.media?.localPath || c.media?.fileName || c.content,
        )
        .join('\n\n');
      await copyToClipboard(text);
      showActionToast(`Copied ${targets.length} clips`);
    },
    [handleCopyItem, copyToClipboard, showActionToast],
  );

  const handleDeleteItems = useCallback(
    async (targets: ClipItem[]) => {
      if (targets.length === 0) return;
      if (isElectron && window.electronAPI) {
        for (const clip of targets) {
          if (clip.media?.localPath) {
            await window.electronAPI.deleteMedia(clip.media.localPath);
          }
        }
      }
      const idList = targets.map((c) => c.id);
      const deletedIds = new Set(idList);
      if (isElectron && window.electronAPI?.patchClips) {
        skipNextFullSaveRef.current = true;
        void window.electronAPI.patchClips({ ids: idList, deleted: true });
      }
      setClips((prev) => prev.filter((c) => !deletedIds.has(c.id)));
      setSelectedIds((prev) => prev.filter((id) => !deletedIds.has(id)));
      setMoveClipIds((prev) => prev.filter((id) => !deletedIds.has(id)));
      if (selectedId && deletedIds.has(selectedId)) {
        setSelectedId(null);
      }
      if (targets.length > 1) {
        showActionToast(`Deleted ${targets.length} clips`);
      }
    },
    [isElectron, selectedId, showActionToast],
  );

  const requestDeleteClips = useCallback(
    (targets: ClipItem[]) => {
      if (targets.length === 0) return;
      if (skipDeleteConfirm) {
        void handleDeleteItems(targets);
        return;
      }
      setDontRemindDelete(false);
      setDeleteClipTargets(targets);
    },
    [skipDeleteConfirm, handleDeleteItems],
  );

  const handleTogglePin = useCallback(
    (id: string) => {
      const current = latestClipsRef.current.find((c) => c.id === id);
      const nextPinned = !current?.pinned;
      if (isElectron && window.electronAPI?.patchClips) {
        skipNextFullSaveRef.current = true;
        void window.electronAPI.patchClips({ ids: [id], pinned: nextPinned });
      }
      setClips((prev) =>
        prev.map((c) => (c.id === id ? { ...c, pinned: nextPinned } : c)),
      );
    },
    [isElectron],
  );

  const handleTogglePinMultiple = useCallback(
    (targets: ClipItem[]) => {
      if (targets.length === 0) return;
      const allPinned = targets.every((c) => Boolean(c.pinned));
      const nextPinned = !allPinned;
      const idList = targets.map((c) => c.id);
      const idSet = new Set(idList);
      if (isElectron && window.electronAPI?.patchClips) {
        skipNextFullSaveRef.current = true;
        void window.electronAPI.patchClips({
          ids: idList,
          pinned: nextPinned,
        });
      }
      setClips((prev) =>
        prev.map((c) => (idSet.has(c.id) ? { ...c, pinned: nextPinned } : c)),
      );
      showActionToast(
        `${allPinned ? 'Unpinned' : 'Pinned'} ${targets.length} clip${targets.length === 1 ? '' : 's'}`,
      );
    },
    [isElectron, showActionToast],
  );

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 't') {
        e.preventDefault();
        setIsCreatingCategory(true);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        const targets = isMultiSelectActive
          ? multiSelectedClips
          : selectedClip
            ? [selectedClip]
            : [];
        if (targets.length > 0 && !isCreatingCategory && !editingTitleId) {
          e.preventDefault();
          const targetIds = targets.map((c) => c.id);
          setMoveClipIds((prev) =>
            prev.length === targetIds.length &&
            targetIds.every((id) => prev.includes(id))
              ? []
              : targetIds,
          );
        }
        return;
      }

      const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
      const isTypingInField =
        activeTag === 'INPUT' || activeTag === 'TEXTAREA';

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        if (
          !isTypingInField &&
          !isCreatingCategory &&
          !editingTitleId &&
          filteredClips.length > 0
        ) {
          e.preventDefault();
          setSelectedIds(filteredClips.map((c) => c.id));
          if (!selectedId) setSelectedId(filteredClips[0].id);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        const hasSelection = Boolean(window.getSelection()?.toString());
        if (
          !isTypingInField &&
          !hasSelection &&
          !isCreatingCategory &&
          !editingTitleId
        ) {
          if (isMultiSelectActive) {
            e.preventDefault();
            void handleCopyMultiple(multiSelectedClips);
            return;
          }
          if (selectedClip) {
            e.preventDefault();
            void handleCopyItem(selectedClip);
          }
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'x') {
        if (deleteClipTargets) {
          e.preventDefault();
          const targets = deleteClipTargets;
          setDeleteClipTargets(null);
          void handleDeleteItems(targets);
          return;
        }
        if (!isTypingInField && !isCreatingCategory && !editingTitleId) {
          const targets = isMultiSelectActive
            ? multiSelectedClips
            : selectedClip
              ? [selectedClip]
              : [];
          if (targets.length > 0) {
            e.preventDefault();
            requestDeleteClips(targets);
          }
        }
        return;
      }

      if (e.key === 'Escape') {
        if (deleteClipTargets) {
          setDeleteClipTargets(null);
          return;
        }
        if (editingTitleId) {
          setEditingTitleId(null);
          setTitleDraft('');
          return;
        }
        if (deleteCategoryTarget) {
          setDeleteCategoryTarget(null);
          return;
        }
        if (backupPrompt) {
          setBackupPrompt(null);
          return;
        }
        if (isDeletingCategory) {
          setIsDeletingCategory(false);
          return;
        }
        if (isCreatingCategory) {
          setIsCreatingCategory(false);
          setNewCategoryName('');
          return;
        }
        if (moveClipIds.length > 0) {
          setMoveClipIds([]);
          return;
        }
        if (isMultiSelectActive) {
          setSelectedIds(selectedClip ? [selectedClip.id] : []);
          return;
        }
        if (query) {
          setQuery('');
          return;
        }
      }

      if (isCreatingCategory || editingTitleId) return;

      if (filteredClips.length === 0) return;
      const currentIndex = filteredClips.findIndex(
        (c) => c.id === selectedClip?.id,
      );

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        scrollClipByKeyboardRef.current = true;
        const next = filteredClips[(currentIndex + 1) % filteredClips.length];
        setSelectedId(next.id);
        setSelectedIds([next.id]);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        scrollClipByKeyboardRef.current = true;
        const prevIdx =
          currentIndex <= 0 ? filteredClips.length - 1 : currentIndex - 1;
        const prev = filteredClips[prevIdx];
        setSelectedId(prev.id);
        setSelectedIds([prev.id]);
      } else if (
        e.key === 'Enter' &&
        document.activeElement !== searchInputRef.current &&
        selectedClip
      ) {
        e.preventDefault();
        if (isMultiSelectActive) {
          void handleCopyMultiple(multiSelectedClips);
        } else {
          void handleCopyItem(selectedClip);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    filteredClips,
    selectedClip,
    selectedId,
    multiSelectedClips,
    isMultiSelectActive,
    query,
    moveClipIds,
    isCreatingCategory,
    isDeletingCategory,
    editingTitleId,
    deleteCategoryTarget,
    deleteClipTargets,
    backupPrompt,
    handleCopyItem,
    handleCopyMultiple,
    handleDeleteItems,
    requestDeleteClips,
  ]);

  useEffect(() => {
    if (!scrollClipByKeyboardRef.current || !selectedClip?.id) return;
    scrollClipByKeyboardRef.current = false;
    const el = clipListRef.current?.querySelector<HTMLElement>(
      `[data-clip-id="${CSS.escape(selectedClip.id)}"]`,
    );
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedClip?.id]);

  useEffect(() => {
    if (!isElectron || !window.electronAPI?.onShortcutTrigger) return;
    return window.electronAPI.onShortcutTrigger((key) => {
      if (key === 'k') {
        searchInputRef.current?.focus();
        return;
      }
      if (key === 't') {
        setIsCreatingCategory(true);
        return;
      }
      if (key === 'e') {
        const targets = isMultiSelectActive
          ? multiSelectedClips
          : selectedClip
            ? [selectedClip]
            : [];
        if (targets.length > 0 && !isCreatingCategory && !editingTitleId) {
          const targetIds = targets.map((c) => c.id);
          setMoveClipIds((prev) =>
            prev.length === targetIds.length &&
            targetIds.every((id) => prev.includes(id))
              ? []
              : targetIds,
          );
        }
        return;
      }

      const activeEl = document.activeElement as
        | HTMLInputElement
        | HTMLTextAreaElement
        | null;
      const activeTag = activeEl?.tagName;
      const isTypingInField =
        activeTag === 'INPUT' || activeTag === 'TEXTAREA';

      if (key === 'c') {
        if (
          isTypingInField &&
          activeEl &&
          activeEl.selectionStart !== null &&
          activeEl.selectionEnd !== null &&
          activeEl.selectionEnd > activeEl.selectionStart
        ) {
          const selected = activeEl.value.slice(
            activeEl.selectionStart,
            activeEl.selectionEnd,
          );
          if (selected) {
            void window.electronAPI?.writeClipboard(selected);
          }
          return;
        }
        const pageSelection = window.getSelection()?.toString();
        if (pageSelection) {
          void window.electronAPI?.writeClipboard(pageSelection);
          return;
        }
        if (!isTypingInField && !isCreatingCategory && !editingTitleId) {
          if (isMultiSelectActive) {
            void handleCopyMultiple(multiSelectedClips);
            return;
          }
          if (selectedClip) {
            void handleCopyItem(selectedClip);
          }
        }
        return;
      }

      if (key === 'x') {
        if (deleteClipTargets) {
          const targets = deleteClipTargets;
          setDeleteClipTargets(null);
          void handleDeleteItems(targets);
          return;
        }
        if (isTypingInField) {
          document.execCommand('cut');
          return;
        }
        if (!isCreatingCategory && !editingTitleId) {
          const targets = isMultiSelectActive
            ? multiSelectedClips
            : selectedClip
              ? [selectedClip]
              : [];
          if (targets.length > 0) {
            requestDeleteClips(targets);
          }
        }
      }
    });
  }, [
    isElectron,
    selectedClip,
    multiSelectedClips,
    isMultiSelectActive,
    isCreatingCategory,
    editingTitleId,
    deleteClipTargets,
    handleCopyItem,
    handleCopyMultiple,
    handleDeleteItems,
    requestDeleteClips,
  ]);

  const handleRestoreBuiltinTemplate = useCallback(
    (id: BuiltinClipCategory) => {
      setHiddenBuiltins((prev) => prev.filter((item) => item !== id));
      setCategoryOrder((prev) => (prev.includes(id) ? prev : [...prev, id]));
      setIsCreatingCategory(false);
      setNewCategoryName('');
      showActionToast(`Restored "${CATEGORY_META[id].label}" clip type`);
    },
    [showActionToast],
  );

  const handleCreateCustomCategory = useCallback(
    (overrideName?: string, overrideBaseType?: BuiltinClipCategory) => {
      const trimmed = (overrideName ?? newCategoryName).trim();
      if (!trimmed) return;
      const baseType = overrideBaseType ?? newCategoryBaseType;

      const hiddenBuiltinMatch = hiddenBuiltins.find(
        (id) => CATEGORY_META[id].label.toLowerCase() === trimmed.toLowerCase(),
      );
      if (hiddenBuiltinMatch) {
        handleRestoreBuiltinTemplate(hiddenBuiltinMatch);
        return;
      }

      const existing = [
        ...visibleBuiltinCategories.map((id) => ({
          id,
          label: CATEGORY_META[id].label,
        })),
        ...customCategories,
      ].find((c) => c.label.toLowerCase() === trimmed.toLowerCase());

      if (existing) {
        showActionToast(`"${existing.label}" clip type already exists`);
        setIsCreatingCategory(false);
        setNewCategoryName('');
        return;
      }

      const slug =
        trimmed
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'custom';
      const id = `custom-${slug}-${Date.now().toString(36).slice(-4)}`;
      const badgeClass =
        CATEGORY_META[baseType]?.badgeClass ??
        CUSTOM_BADGE_PALETTE[
          customCategories.length % CUSTOM_BADGE_PALETTE.length
        ];

      setCustomCategories((prev) => [
        ...prev,
        { id, label: trimmed, badgeClass, baseType },
      ]);
      setCategoryOrder((prev) => (prev.includes(id) ? prev : [...prev, id]));
      setIsCreatingCategory(false);
      setNewCategoryName('');
      showActionToast(
        `Created "${trimmed}" (${CATEGORY_META[baseType].label})`,
      );
    },
    [
      newCategoryName,
      newCategoryBaseType,
      hiddenBuiltins,
      visibleBuiltinCategories,
      customCategories,
      handleRestoreBuiltinTemplate,
      showActionToast,
    ],
  );

  const handleTypeTemplateClick = useCallback(
    (builtinId: BuiltinClipCategory) => {
      if (newCategoryName.trim()) {
        setNewCategoryBaseType(builtinId);
        return;
      }
      if (hiddenBuiltins.includes(builtinId)) {
        handleRestoreBuiltinTemplate(builtinId);
        return;
      }
      handleCreateCustomCategory(CATEGORY_META[builtinId].label, builtinId);
    },
    [
      newCategoryName,
      hiddenBuiltins,
      handleRestoreBuiltinTemplate,
      handleCreateCustomCategory,
    ],
  );

  const executeBackup = useCallback(
    (clipsToExport: ClipItem[], skippedCount = 0) => {
      const sanitizedClips = clipsToExport.map((c) =>
        isClipSecret(c, customCategories)
          ? {
              ...c,
              content: getClipMaskedDisplay(c),
            }
          : c,
      );
      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        clips: sanitizedClips,
        customCategories,
        categoryOrder,
        hiddenBuiltins,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const dateStamp = new Date().toISOString().slice(0, 10);
      const link = document.createElement('a');
      link.href = url;
      link.download = `clipture-backup-${dateStamp}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      const textCount = clipsToExport.filter((c) => c.kind === 'text').length;
      const mediaCount = clipsToExport.length - textCount;
      showActionToast(
        skippedCount > 0
          ? `Backed up ${clipsToExport.length} clips (${textCount} text, ${mediaCount} media · skipped ${skippedCount} ≥ 5 MB)`
          : `Backed up ${clipsToExport.length} clips (${textCount} text, ${mediaCount} media)`,
      );
    },
    [customCategories, categoryOrder, hiddenBuiltins, showActionToast],
  );

  const handleBackupClips = useCallback(() => {
    const eligible = clips.filter(
      (c) => !c.media || c.media.sizeBytes < MAX_BACKUP_FILE_BYTES,
    );
    const skipped = clips.filter(
      (c) => Boolean(c.media && c.media.sizeBytes >= MAX_BACKUP_FILE_BYTES),
    );

    if (skipped.length > 0) {
      setBackupPrompt({ eligible, skipped });
      return;
    }

    if (eligible.length === 0) {
      showActionToast('No clips to back up');
      return;
    }

    executeBackup(eligible);
  }, [clips, executeBackup, showActionToast]);

  const handleRestoreFile = useCallback(
    async (file: File) => {
      try {
        const raw = await file.text();
        const parsed = JSON.parse(raw) as unknown;
        const rawItems = Array.isArray(parsed)
          ? parsed
          : parsed &&
              typeof parsed === 'object' &&
              'clips' in parsed &&
              Array.isArray((parsed as { clips: unknown }).clips)
            ? (parsed as { clips: unknown[] }).clips
            : null;

        if (!rawItems) {
          showActionToast('Invalid backup file format');
          return;
        }

        const safeImageDataUrlRegex =
          /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
        const validItems = rawItems
          .filter((item): item is ClipItem => {
            if (!item || typeof item !== 'object') return false;
            const c = item as Partial<ClipItem>;
            return (
              typeof c.id === 'string' &&
              typeof c.content === 'string' &&
              typeof c.category === 'string' &&
              typeof c.createdAt === 'string'
            );
          })
          .map((c) => {
            const sanitizedMedia = c.media
              ? {
                  fileName: String(c.media.fileName || 'file'),
                  mimeType: String(c.media.mimeType || 'application/octet-stream'),
                  sizeBytes: Number(c.media.sizeBytes) || 0,
                  dataUrl:
                    typeof c.media.dataUrl === 'string' &&
                    safeImageDataUrlRegex.test(c.media.dataUrl)
                      ? c.media.dataUrl
                      : undefined,
                  width:
                    typeof c.media.width === 'number' ? c.media.width : undefined,
                  height:
                    typeof c.media.height === 'number'
                      ? c.media.height
                      : undefined,
                }
              : undefined;
            return {
              ...c,
              kind: c.kind ?? 'text',
              tags: Array.isArray(c.tags) ? c.tags.filter((t) => typeof t === 'string') : [],
              isSensitive: Boolean(c.isSensitive),
              privacyReason: c.privacyReason ?? null,
              maskedPreview: c.maskedPreview ?? c.content,
              aiBlocked: Boolean(c.aiBlocked ?? c.isSensitive),
              media: sanitizedMedia,
            };
          });

        if (validItems.length === 0) {
          showActionToast('No valid clips found in backup');
          return;
        }

        const allowedBadges = new Set([
          ...CUSTOM_BADGE_PALETTE,
          ...Object.values(CATEGORY_META).map((m) => m.badgeClass),
        ]);
        const builtinSet = new Set<string>(BUILTIN_CATEGORIES);

        const rawCats =
          parsed &&
          typeof parsed === 'object' &&
          'customCategories' in parsed &&
          Array.isArray(
            (parsed as { customCategories: unknown }).customCategories,
          )
            ? (parsed as { customCategories: unknown[] }).customCategories
            : [];

        const importedCats: CustomCategory[] = rawCats
          .filter(
            (c): c is Partial<CustomCategory> & { id: string; label: string } =>
              Boolean(
                c &&
                  typeof c === 'object' &&
                  typeof (c as CustomCategory).id === 'string' &&
                  typeof (c as CustomCategory).label === 'string',
              ),
          )
          .map((c, idx) => {
            const baseType =
              c.baseType && builtinSet.has(c.baseType)
                ? c.baseType
                : undefined;
            const fallbackBadge = baseType
              ? CATEGORY_META[baseType].badgeClass
              : CUSTOM_BADGE_PALETTE[idx % CUSTOM_BADGE_PALETTE.length];
            return {
              id: c.id,
              label: c.label,
              baseType,
              badgeClass:
                typeof c.badgeClass === 'string' && allowedBadges.has(c.badgeClass)
                  ? c.badgeClass
                  : fallbackBadge,
            };
          });

        // Also recover any custom folder IDs referenced by clips even if customCategories was absent
        const knownCatIds = new Set<string>([
          ...BUILTIN_CATEGORIES,
          ...importedCats.map((c) => c.id),
        ]);
        const recoveredCats: CustomCategory[] = [];
        for (const item of validItems) {
          if (!knownCatIds.has(item.category)) {
            knownCatIds.add(item.category);
            const match = item.category.match(/^custom-(.+)-[a-z0-9]{4}$/i);
            const rawLabel = match
              ? match[1].replace(/-/g, ' ')
              : item.category;
            const label = rawLabel.replace(/\b\w/g, (ch) => ch.toUpperCase());
            recoveredCats.push({
              id: item.category,
              label,
              baseType: 'note',
              badgeClass:
                CUSTOM_BADGE_PALETTE[
                  (importedCats.length + recoveredCats.length) %
                    CUSTOM_BADGE_PALETTE.length
                ],
            });
          }
        }
        const allRestoredCats = [...importedCats, ...recoveredCats];

        let restoredCatCount = 0;
        if (allRestoredCats.length > 0) {
          setCustomCategories((prev) => {
            const byId = new Map(prev.map((c) => [c.id, c]));
            for (const c of allRestoredCats) {
              if (!byId.has(c.id)) {
                restoredCatCount += 1;
              }
              byId.set(c.id, c);
            }
            const nextCats = Array.from(byId.values());
            try {
              localStorage.setItem(
                CUSTOM_CATEGORIES_KEY,
                JSON.stringify(nextCats),
              );
            } catch {
              // Ignore storage errors
            }
            return nextCats;
          });
        }

        // Unhide any builtin folders used by restored clips (or restore hiddenBuiltins from backup)
        const usedBuiltins = new Set(
          validItems
            .map((c) => c.category)
            .filter((cat): cat is BuiltinClipCategory => builtinSet.has(cat)),
        );
        const backupHidden =
          parsed &&
          typeof parsed === 'object' &&
          'hiddenBuiltins' in parsed &&
          Array.isArray((parsed as { hiddenBuiltins: unknown }).hiddenBuiltins)
            ? (parsed as { hiddenBuiltins: unknown[] }).hiddenBuiltins.filter(
                (id): id is BuiltinClipCategory =>
                  typeof id === 'string' &&
                  builtinSet.has(id) &&
                  !usedBuiltins.has(id as BuiltinClipCategory),
              )
            : null;
        setHiddenBuiltins((prev) => {
          const nextHidden = backupHidden
            ? backupHidden
            : prev.filter((id) => !usedBuiltins.has(id));
          try {
            localStorage.setItem(
              HIDDEN_BUILTINS_KEY,
              JSON.stringify(nextHidden),
            );
          } catch {
            // Ignore storage errors
          }
          return nextHidden;
        });

        const backupOrder =
          parsed &&
          typeof parsed === 'object' &&
          'categoryOrder' in parsed &&
          Array.isArray((parsed as { categoryOrder: unknown }).categoryOrder)
            ? (parsed as { categoryOrder: unknown[] }).categoryOrder.filter(
                (id): id is string => typeof id === 'string',
              )
            : [];
        setCategoryOrder((prev) => {
          const mergedOrder = [...backupOrder];
          for (const id of prev) {
            if (!mergedOrder.includes(id)) mergedOrder.push(id);
          }
          for (const c of allRestoredCats) {
            if (!mergedOrder.includes(c.id)) mergedOrder.push(c.id);
          }
          for (const b of usedBuiltins) {
            if (!mergedOrder.includes(b)) mergedOrder.push(b);
          }
          try {
            localStorage.setItem(
              CATEGORY_ORDER_KEY,
              JSON.stringify(mergedOrder),
            );
          } catch {
            // Ignore storage errors
          }
          return mergedOrder;
        });

        const currentClips = latestClipsRef.current;
        const existingIds = new Set(currentClips.map((c) => c.id));
        const restoredById = new Map(validItems.map((c) => [c.id, c]));
        const updatedExisting = currentClips.map((c) => {
          const backupClip = restoredById.get(c.id);
          return backupClip ? { ...c, category: backupClip.category, title: backupClip.title ?? c.title, pinned: backupClip.pinned ?? c.pinned } : c;
        });
        const newOnes = validItems.filter((c) => !existingIds.has(c.id));
        const addedCount = newOnes.length;
        const merged = [...newOnes, ...updatedExisting].sort(
          (a, b) =>
            new Date(b.createdAt).getTime() -
            new Date(a.createdAt).getTime(),
        );
        const totalCount = merged.length;

        skipNextFullSaveRef.current = true;
        setClips(merged);
        persistClipsNow(merged);

        if (addedCount > 0) {
          setActiveCategory('all');
          setQuery('');
          setSelectedId(newOnes[0].id);
          setSelectedIds([newOnes[0].id]);
        } else {
          setSelectedId((prev) => prev ?? validItems[0].id);
        }

        const folderSuffix =
          allRestoredCats.length > 0
            ? ` · ${restoredCatCount > 0 ? restoredCatCount : allRestoredCats.length} folder${allRestoredCats.length === 1 ? '' : 's'}`
            : '';
        showActionToast(
          addedCount > 0
            ? `Restored ${addedCount} clip${addedCount === 1 ? '' : 's'}${folderSuffix} (${totalCount} total)`
            : `Restored ${validItems.length} clip${validItems.length === 1 ? '' : 's'}${folderSuffix}`,
        );
      } catch {
        showActionToast('Could not read backup JSON');
      }
    },
    [persistClipsNow, showActionToast],
  );

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    if (files.length === 1 && files[0].name.toLowerCase().endsWith('.json')) {
      const droppedFile = files[0];
      void droppedFile
        .text()
        .then((raw) => {
          try {
            const parsed = JSON.parse(raw) as unknown;
            const isBackupObject =
              parsed &&
              typeof parsed === 'object' &&
              'clips' in parsed &&
              Array.isArray((parsed as { clips: unknown }).clips);
            const isBackupArray =
              Array.isArray(parsed) &&
              parsed.length > 0 &&
              typeof parsed[0] === 'object' &&
              parsed[0] !== null &&
              'id' in parsed[0] &&
              'content' in parsed[0] &&
              'createdAt' in parsed[0];
            if (isBackupObject || isBackupArray) {
              return handleRestoreFile(droppedFile);
            }
          } catch {
            // Not valid JSON; ingest as regular file
          }
          return ingestFiles(files);
        })
        .catch(() => ingestFiles(files));
      return;
    }
    void ingestFiles(files);
  };



  const isRevealed = selectedClip ? Boolean(revealedIds[selectedClip.id]) : false;

  return (
    <div
      className="relative flex h-screen flex-col bg-[#F5F3EE] text-[#1E293B]"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      {/* Backup 5 MB Limit Prompt */}
      {backupPrompt && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="backup-limit-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1E293B]/45 p-4"
        >
          <div className="w-full max-w-md border-2 border-[#2C3038] bg-[#FCFBF8] p-5 shadow-[6px_6px_0_#2C3038]">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 border-2 border-[#2C3038] bg-[#F3E8B8] px-2 py-0.5 text-[11px] font-bold uppercase text-[#1E293B]">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                5 MB File Limit
              </span>
              <button
                type="button"
                onClick={() => setBackupPrompt(null)}
                aria-label="Close backup prompt"
                className="nb-press bg-[#EAE6DC] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <h2
              id="backup-limit-title"
              className="text-base font-bold uppercase tracking-tight text-[#1E293B]"
            >
              Large files excluded from backup
            </h2>
            <p className="mt-1.5 text-xs font-medium text-[#475569]">
              Only files under 5 MB can be backed up. {backupPrompt.skipped.length}{' '}
              file{backupPrompt.skipped.length === 1 ? '' : 's'} will be skipped:
            </p>

            <ul className="mt-3 max-h-36 space-y-1.5 overflow-y-auto border-2 border-[#2C3038] bg-[#F5F3EE] p-2.5">
              {backupPrompt.skipped.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 text-xs font-bold text-[#1E293B]"
                >
                  <span className="truncate">
                    {item.media?.fileName ?? item.content}
                  </span>
                  <span className="shrink-0 border border-[#2C3038] bg-[#F4C7C3] px-1.5 py-0.5 text-[10px]">
                    {formatBytes(item.media?.sizeBytes ?? 0)}
                  </span>
                </li>
              ))}
            </ul>

            <p className="mt-3 text-xs font-bold text-[#1E293B]">
              {backupPrompt.eligible.length} clip
              {backupPrompt.eligible.length === 1 ? '' : 's'} under 5 MB ready
              to back up.
            </p>

            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setBackupPrompt(null)}
                className="nb-press bg-[#FCFBF8] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#EAE6DC]"
              >
                Cancel
              </button>
              {backupPrompt.eligible.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const { eligible, skipped } = backupPrompt;
                    setBackupPrompt(null);
                    executeBackup(eligible, skipped.length);
                  }}
                  className="nb-press bg-[#CBE4D3] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#F3E8B8]"
                >
                  Only Under 5 MB ({backupPrompt.eligible.length})
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setBackupPrompt(null);
                  executeBackup(clips);
                }}
                className="nb-press nb-button-primary px-3 py-1.5 text-xs uppercase"
              >
                Back Up All Anyway ({clips.length})
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Clip Type / Clips Confirmation */}
      {deleteCategoryTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-category-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1E293B]/45 p-4"
        >
          <div className="w-full max-w-sm border-2 border-[#2C3038] bg-[#FCFBF8] p-5 shadow-[6px_6px_0_#2C3038]">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 border-2 border-[#2C3038] bg-[#F4C7C3] px-2 py-0.5 text-[11px] font-bold uppercase text-[#1E293B]">
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                {deleteCategoryTarget.isCustom
                  ? 'Delete Clip Type & Clips'
                  : 'Delete Clips'}
              </span>
              <button
                type="button"
                onClick={() => setDeleteCategoryTarget(null)}
                aria-label="Close delete confirmation"
                className="nb-press bg-[#EAE6DC] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {(() => {
              const customIds = new Set(customCategories.map((c) => c.id));
              const matchingClips =
                deleteCategoryTarget.id === 'all'
                  ? clips.filter((c) => !customIds.has(c.category))
                  : clips.filter((c) => c.category === deleteCategoryTarget.id);
              const count = matchingClips.length;
              const keptCount =
                deleteCategoryTarget.id === 'all' ? clips.length - count : 0;

              return (
                <>
                  <h2
                    id="delete-category-title"
                    className="text-base font-bold uppercase tracking-tight text-[#1E293B]"
                  >
                    {deleteCategoryTarget.id === 'all'
                      ? keptCount > 0
                        ? `Clear ${count} unfiled clip${count === 1 ? '' : 's'}?`
                        : `Delete all ${count} clip${count === 1 ? '' : 's'}?`
                      : deleteCategoryTarget.isCustom
                        ? `Delete "${deleteCategoryTarget.label}"?`
                        : `Delete all "${deleteCategoryTarget.label}" clips?`}
                  </h2>
                  <p className="mt-1.5 text-xs font-medium text-[#475569]">
                    {deleteCategoryTarget.id === 'all'
                      ? count > 0
                        ? keptCount > 0
                          ? `${count} clip${count === 1 ? '' : 's'} will be permanently deleted. ${keptCount} clip${keptCount === 1 ? '' : 's'} in custom folders will be kept.`
                          : `All ${count} clip${count === 1 ? '' : 's'} will be permanently deleted.`
                        : keptCount > 0
                          ? `All ${keptCount} remaining clip${keptCount === 1 ? '' : 's'} are inside custom folders.`
                          : 'There are no clips to delete.'
                      : count > 0
                        ? `${count} clip${count === 1 ? '' : 's'} inside "${deleteCategoryTarget.label}" will be permanently deleted and the clip type will be removed${deleteCategoryTarget.isCustom ? '.' : ' (restore anytime from + templates).'}`
                        : `No clips are in "${deleteCategoryTarget.label}". Removing this clip type${deleteCategoryTarget.isCustom ? '.' : ' (restore anytime from + templates).'}`}
                  </p>

                  <div className="mt-4 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setDeleteCategoryTarget(null)}
                      className="nb-press bg-[#FCFBF8] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#EAE6DC]"
                    >
                      Cancel
                    </button>
                    {(count > 0 || deleteCategoryTarget.id !== 'all') && (
                      <button
                        type="button"
                        onClick={() => {
                          const target = deleteCategoryTarget;
                          if (isElectron && window.electronAPI) {
                            for (const c of matchingClips) {
                              if (c.media?.localPath) {
                                void window.electronAPI.deleteMedia(
                                  c.media.localPath,
                                );
                              }
                            }
                          }
                          const deletedIds = new Set(
                            matchingClips.map((c) => c.id),
                          );
                          setClips((prev) =>
                            target.id === 'all'
                              ? prev.filter((c) => customIds.has(c.category))
                              : prev.filter((c) => c.category !== target.id),
                          );
                          if (target.isCustom) {
                            setCustomCategories((prev) =>
                              prev.filter((c) => c.id !== target.id),
                            );
                          } else if (target.id !== 'all') {
                            setHiddenBuiltins((prev) =>
                              prev.includes(target.id as BuiltinClipCategory)
                                ? prev
                                : [...prev, target.id as BuiltinClipCategory],
                            );
                          }
                          if (activeCategory === target.id) {
                            setActiveCategory('all');
                          }
                          if (selectedId && deletedIds.has(selectedId)) {
                            setSelectedId(null);
                          }
                          setDeleteCategoryTarget(null);
                          setIsDeletingCategory(false);
                          showActionToast(
                            target.id === 'all'
                              ? keptCount > 0
                                ? `Cleared ${count} clip${count === 1 ? '' : 's'} (kept ${keptCount} in folders)`
                                : `Deleted all ${count} clip${count === 1 ? '' : 's'}`
                              : `Deleted "${target.label}" (${count} clip${count === 1 ? '' : 's'})`,
                          );
                        }}
                        className="nb-press bg-[#F4C7C3] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#efaba5]"
                      >
                        {deleteCategoryTarget.id === 'all'
                          ? `Clear ${count} Clip${count === 1 ? '' : 's'}`
                          : count > 0
                            ? `Delete Type & ${count} Clip${count === 1 ? '' : 's'}`
                            : 'Delete Type'}
                      </button>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* Software Update Modal */}
      {updateModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="software-update-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1E293B]/45 p-4"
        >
          <div className="w-full max-w-md border-2 border-[#2C3038] bg-[#FCFBF8] p-5 shadow-[6px_6px_0_#2C3038]">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 border-2 border-[#2C3038] bg-[#CBE4D3] px-2 py-0.5 text-[11px] font-bold uppercase text-[#1E293B]">
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Clipture Update
              </span>
              <button
                type="button"
                disabled={updateStatus === 'downloading'}
                onClick={() => setUpdateModalOpen(false)}
                aria-label="Close update dialog"
                className="nb-press bg-[#EAE6DC] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038] disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <h2
              id="software-update-title"
              className="text-base font-bold uppercase tracking-tight text-[#1E293B]"
            >
              {updateStatus === 'checking'
                ? 'Checking for updates...'
                : updateStatus === 'available'
                  ? `Update Available: v${updateInfo?.version}`
                  : updateStatus === 'downloading'
                    ? `Downloading v${updateInfo?.version}...`
                    : updateStatus === 'up-to-date'
                      ? 'Clipture is up to date'
                      : 'Update Check Failed'}
            </h2>

            <p className="mt-1 text-xs font-medium text-[#475569]">
              Current version: v{appVersion}
            </p>

            {updateStatus === 'available' && updateInfo?.body && (
              <div className="mt-3 max-h-36 overflow-y-auto whitespace-pre-wrap border-2 border-[#2C3038] bg-[#F5F3EE] p-2.5 text-xs font-medium text-[#1E293B]">
                {updateInfo.body}
              </div>
            )}

            {updateStatus === 'downloading' && (
              <div className="mt-3 border-2 border-[#2C3038] bg-[#F5F3EE] p-3">
                <div className="mb-1.5 flex items-center justify-between text-xs font-bold text-[#1E293B]">
                  <span>Installing update...</span>
                  <span>{downloadProgress ?? 0}%</span>
                </div>
                <div className="h-3 w-full border-2 border-[#2C3038] bg-[#FCFBF8]">
                  <div
                    className="h-full bg-[#CBE4D3] transition-all duration-150"
                    style={{ width: `${downloadProgress ?? 0}%` }}
                  />
                </div>
              </div>
            )}

            {updateStatus === 'error' && updateError && (
              <p className="mt-3 border-2 border-[#2C3038] bg-[#F4C7C3] px-2.5 py-2 text-xs font-bold text-[#1E293B]">
                {updateError}
              </p>
            )}

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={updateStatus === 'downloading'}
                onClick={() => setUpdateModalOpen(false)}
                className="nb-press bg-[#FCFBF8] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#EAE6DC] disabled:opacity-50"
              >
                Close
              </button>
              {updateStatus === 'available' ? (
                <button
                  type="button"
                  onClick={() => void handleInstallUpdate()}
                  className="nb-press nb-button-primary px-3 py-1.5 text-xs uppercase"
                >
                  Update & Restart
                </button>
              ) : updateStatus !== 'downloading' ? (
                <button
                  type="button"
                  disabled={updateStatus === 'checking'}
                  onClick={() => void runUpdateCheck()}
                  className="nb-press bg-[#F3E8B8] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#CBE4D3] disabled:opacity-50"
                >
                  Check Again
                </button>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* Custom Shortcuts Modal */}
      {shortcutModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="custom-shortcuts-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1E293B]/45 p-4"
        >
          <div className="w-full max-w-md border-2 border-[#2C3038] bg-[#FCFBF8] p-5 shadow-[6px_6px_0_#2C3038]">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 border-2 border-[#2C3038] bg-[#CBDDF0] px-2 py-0.5 text-[11px] font-bold uppercase text-[#1E293B]">
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                Custom Shortcuts
              </span>
              <button
                type="button"
                onClick={() => {
                  setRecordingShortcutField(null);
                  setShortcutModalOpen(false);
                }}
                aria-label="Close custom shortcuts"
                className="nb-press bg-[#EAE6DC] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <h2
              id="custom-shortcuts-title"
              className="text-base font-bold uppercase tracking-tight text-[#1E293B]"
            >
              Customize Global Commands
            </h2>
            <p className="mt-1 text-xs font-medium text-[#475569]">
              Click Record and press a modifier + key combination (e.g.{' '}
              {isWindows ? 'Ctrl+Alt+V' : '⌥⌘V'}).
            </p>

            <div className="mt-4 space-y-3">
              {(
                [
                  {
                    key: 'toggleShortcut' as const,
                    label: 'Show / Hide Clipture',
                  },
                  {
                    key: 'drawerShortcut' as const,
                    label: 'Quick Cursor Popup',
                  },
                ] as const
              ).map(({ key, label }) => {
                const isRecording = recordingShortcutField === key;
                return (
                  <div
                    key={key}
                    className="border-2 border-[#2C3038] bg-[#F5F3EE] p-3"
                  >
                    <div className="mb-1.5 text-xs font-bold uppercase text-[#1E293B]">
                      {label}
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly={isRecording}
                        value={
                          isRecording
                            ? 'Press modifier + key...'
                            : shortcutDraft[key]
                        }
                        onChange={(e) =>
                          setShortcutDraft((prev) => ({
                            ...prev,
                            [key]: e.target.value,
                          }))
                        }
                        onKeyDown={(e) => {
                          if (!isRecording) return;
                          e.preventDefault();
                          e.stopPropagation();
                          if (
                            e.key === 'Meta' ||
                            e.key === 'Shift' ||
                            e.key === 'Alt' ||
                            e.key === 'Control'
                          ) {
                            return;
                          }
                          if (
                            !e.metaKey &&
                            !e.ctrlKey &&
                            !e.altKey &&
                            !e.shiftKey
                          ) {
                            setShortcutError(
                              'Include at least one modifier (Cmd/Ctrl/Alt/Shift)',
                            );
                            return;
                          }
                          const parts: string[] = [];
                          if (e.metaKey) parts.push('Super');
                          if (e.ctrlKey) parts.push('Control');
                          if (e.altKey) parts.push('Alt');
                          if (e.shiftKey) parts.push('Shift');
                          let keyName: string;
                          if (e.code === 'Space') keyName = 'Space';
                          else if (e.code.startsWith('Key'))
                            keyName = e.code.slice(3);
                          else if (e.code.startsWith('Digit'))
                            keyName = e.code.slice(5);
                          else if (/^F([1-9]|1[0-2])$/.test(e.code))
                            keyName = e.code;
                          else if (e.key.length === 1)
                            keyName = e.key.toUpperCase();
                          else keyName = e.code;
                          parts.push(keyName);
                          setShortcutError(null);
                          setShortcutDraft((prev) => ({
                            ...prev,
                            [key]: parts.join('+'),
                          }));
                          setRecordingShortcutField(null);
                        }}
                        className={`min-w-0 flex-1 border-2 border-[#2C3038] px-2.5 py-1.5 font-mono text-xs font-bold text-[#1E293B] ${
                          isRecording ? 'bg-[#F3E8B8]' : 'bg-[#FCFBF8]'
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setShortcutError(null);
                          setRecordingShortcutField(isRecording ? null : key);
                        }}
                        className={`nb-press shrink-0 px-2.5 py-1.5 text-xs uppercase shadow-[2px_2px_0_#2C3038] ${
                          isRecording
                            ? 'bg-[#F4C7C3] text-[#1E293B]'
                            : 'bg-[#F3E8B8] text-[#1E293B]'
                        }`}
                      >
                        {isRecording ? 'Cancel' : 'Record'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {shortcutError && (
              <p className="mt-3 border-2 border-[#2C3038] bg-[#F4C7C3] px-2.5 py-1.5 text-xs font-bold text-[#1E293B]">
                {shortcutError}
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  setShortcutError(null);
                  setRecordingShortcutField(null);
                  setShortcutDraft({
                    toggleShortcut: 'CmdOrCtrl+Shift+V',
                    drawerShortcut: 'CmdOrCtrl+Alt+V',
                  });
                }}
                className="nb-press bg-[#EAE6DC] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#F3E8B8]"
              >
                Reset Defaults
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setRecordingShortcutField(null);
                    setShortcutModalOpen(false);
                  }}
                  className="nb-press bg-[#FCFBF8] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#EAE6DC]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!window.electronAPI?.setShortcuts) return;
                    try {
                      const saved = await window.electronAPI.setShortcuts(
                        shortcutDraft,
                      );
                      setShortcutConfig(saved);
                      setShortcutModalOpen(false);
                      setRecordingShortcutField(null);
                      showActionToast('Saved custom shortcuts');
                    } catch (err) {
                      setShortcutError(
                        typeof err === 'string'
                          ? err
                          : err instanceof Error
                            ? err.message
                            : 'Could not save shortcuts',
                      );
                    }
                  }}
                  className="nb-press nb-button-primary px-3 py-1.5 text-xs uppercase"
                >
                  Save Shortcuts
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete Selected Clip(s) Confirmation */}
      {deleteClipTargets && deleteClipTargets.length > 0 && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-clip-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1E293B]/45 p-4"
        >
          <div className="w-full max-w-sm border-2 border-[#2C3038] bg-[#FCFBF8] p-5 shadow-[6px_6px_0_#2C3038]">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 border-2 border-[#2C3038] bg-[#F4C7C3] px-2 py-0.5 text-[11px] font-bold uppercase text-[#1E293B]">
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                {deleteClipTargets.length > 1
                  ? `Delete ${deleteClipTargets.length} Clips`
                  : 'Delete Clip'}
              </span>
              <button
                type="button"
                onClick={() => setDeleteClipTargets(null)}
                aria-label="Close delete clip confirmation"
                className="nb-press bg-[#EAE6DC] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <h2
              id="delete-clip-title"
              className="text-base font-bold uppercase tracking-tight text-[#1E293B]"
            >
              {deleteClipTargets.length > 1
                ? `Delete ${deleteClipTargets.length} selected clips?`
                : 'Delete this clip?'}
            </h2>
            {deleteClipTargets.length === 1 ? (
              <p className="mt-1.5 truncate border-2 border-[#2C3038] bg-[#F5F3EE] px-2.5 py-1.5 font-mono text-xs font-medium text-[#1E293B]">
                {deleteClipTargets[0].title ||
                  deleteClipTargets[0].media?.fileName ||
                  deleteClipTargets[0].maskedPreview}
              </p>
            ) : (
              <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto border-2 border-[#2C3038] bg-[#F5F3EE] p-2">
                {deleteClipTargets.slice(0, 6).map((c) => (
                  <li
                    key={c.id}
                    className="truncate font-mono text-[11px] font-medium text-[#1E293B]"
                  >
                    • {c.title || c.media?.fileName || c.maskedPreview}
                  </li>
                ))}
                {deleteClipTargets.length > 6 && (
                  <li className="text-[11px] font-bold text-[#475569]">
                    +{deleteClipTargets.length - 6} more...
                  </li>
                )}
              </ul>
            )}

            <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs font-bold text-[#1E293B]">
              <input
                type="checkbox"
                checked={dontRemindDelete}
                onChange={(e) => setDontRemindDelete(e.target.checked)}
                className="h-4 w-4 accent-[#1E293B]"
              />
              Don&apos;t remind me again
            </label>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteClipTargets(null)}
                className="nb-press bg-[#FCFBF8] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#EAE6DC]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const targets = deleteClipTargets;
                  if (dontRemindDelete) {
                    setSkipDeleteConfirm(true);
                  }
                  setDeleteClipTargets(null);
                  void handleDeleteItems(targets);
                }}
                className="nb-press bg-[#F4C7C3] px-3 py-1.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#efaba5]"
              >
                {deleteClipTargets.length > 1
                  ? `Delete ${deleteClipTargets.length} Clips`
                  : 'Delete Clip'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Drag & Drop Overlay */}
      {isDragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#F5F3EE]/90">
          <div className="border-2 border-[#2C3038] bg-[#F3E8B8] px-10 py-8 text-center shadow-[6px_6px_0_#2C3038]">
            <Upload
              className="mx-auto mb-3 h-9 w-9 text-[#1E293B]"
              aria-hidden="true"
            />
            <h2 className="text-base font-bold uppercase tracking-tight text-[#1E293B]">
              Drop images or files to save locally
            </h2>
            <p className="mt-1 text-xs font-medium text-[#475569]">
              Stored privately on your device. Nothing leaves your Mac.
            </p>
          </div>
        </div>
      )}

      {/* Hidden file picker */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(e) => {
          if (e.target.files) {
            void ingestFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {/* Hidden backup picker */}
      <input
        ref={backupInputRef}
        type="file"
        accept=".json"
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) {
            void handleRestoreFile(file);
            e.target.value = '';
          }
        }}
      />

      {/* macOS Window Controls Strip */}
      {isElectron && !isWindows && (
        <div
          data-tauri-drag-region
          className="titlebar-drag h-7 w-full shrink-0 border-b-2 border-[#2C3038] bg-[#EAE6DC]"
        />
      )}

      {/* Top Bar */}
      <header
        data-tauri-drag-region
        className="titlebar-drag flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C3038] bg-[#EAE6DC] px-3 py-2 lg:px-4 lg:py-2.5"
      >
        <div className="titlebar-no-drag flex shrink-0 items-center gap-1.5 lg:gap-2">
          <img
            src={appIcon}
            alt="Clipture"
            className="h-8 w-8 shrink-0 object-contain lg:h-9 lg:w-9"
          />
          <h1 className="text-sm font-bold uppercase tracking-tight text-[#1E293B] lg:text-base">
            Clipture
          </h1>
          <span className="inline-flex items-center gap-1 border-2 border-[#2C3038] bg-[#CBE4D3] px-1.5 py-0.5 text-[10px] font-bold uppercase text-[#1E293B] lg:px-2 lg:text-[11px]">
            <ShieldCheck className="h-3 w-3 lg:h-3.5 lg:w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Local-Only · Privacy Guard</span>
            <span className="sm:hidden">Local-Only</span>
          </span>
        </div>

        <div className="titlebar-no-drag grid shrink-0 grid-cols-3 gap-1.5 lg:flex lg:flex-wrap lg:items-center lg:gap-2">
          <button
            type="button"
            onClick={handleBackupClips}
            title="Export clips (files under 5 MB) to a local JSON backup"
            className="nb-press inline-flex items-center justify-center gap-1 whitespace-nowrap bg-[#FCFBF8] px-2 py-0.5 text-[10px] uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#F3E8B8] lg:text-[11px]"
          >
            <Download className="h-3 w-3 shrink-0" aria-hidden="true" />
            Backup
          </button>
          <button
            type="button"
            onClick={() => backupInputRef.current?.click()}
            title="Restore clips from a local JSON backup"
            className="nb-press inline-flex items-center justify-center gap-1 whitespace-nowrap bg-[#FCFBF8] px-2 py-0.5 text-[10px] uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#CBDDF0] lg:text-[11px]"
          >
            <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
            Restore
          </button>
          <button
            type="button"
            disabled={
              clips.filter(
                (c) => !customCategories.some((cat) => cat.id === c.category),
              ).length === 0
            }
            onClick={() =>
              setDeleteCategoryTarget({
                id: 'all',
                label: 'All',
                isCustom: false,
              })
            }
            title="Clear all clips except those in custom folders"
            className="nb-press inline-flex items-center justify-center gap-1 whitespace-nowrap bg-[#F4C7C3] px-2 py-0.5 text-[10px] uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#efaba5] disabled:opacity-45 disabled:shadow-none lg:text-[11px]"
          >
            <Trash2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            Clear All
          </button>

          <span className="hidden items-center gap-1.5 border-2 border-[#2C3038] bg-[#FCFBF8] px-2.5 py-1 text-[11px] font-bold text-[#1E293B] lg:inline-flex">
            <Monitor className="h-3.5 w-3.5 text-[#1E293B]" aria-hidden="true" />
            {isElectron
              ? 'Desktop Auto-Capture'
              : `Web Mode (${isWindows ? 'Ctrl+V' : 'Cmd+V'})`}
          </span>

          {isElectron ? (
            <button
              type="button"
              onClick={() => void handleToggleAutoLaunch()}
              aria-pressed={autoLaunch}
              className={`nb-press hidden px-2.5 py-1 text-[11px] shadow-[2px_2px_0_#2C3038] lg:inline-flex ${
                autoLaunch
                  ? 'bg-[#CBE4D3] text-[#1E293B]'
                  : 'bg-[#FCFBF8] text-[#1E293B]'
              }`}
            >
              Auto-Start: {autoLaunch ? 'On' : 'Off'}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setFocusAutoImport((v) => !v)}
              aria-pressed={focusAutoImport}
              className={`nb-press hidden px-2.5 py-1 text-[11px] shadow-[2px_2px_0_#2C3038] lg:inline-flex ${
                focusAutoImport
                  ? 'bg-[#CBDDF0] text-[#1E293B]'
                  : 'bg-[#FCFBF8] text-[#1E293B]'
              }`}
            >
              Focus Sync: {focusAutoImport ? 'On' : 'Off'}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const next = !soundEnabled;
              setSoundEnabled(next);
              if (next) playClipSound();
            }}
            aria-pressed={soundEnabled}
            title={
              soundEnabled
                ? 'Clip sound: On (click to mute)'
                : 'Clip sound: Off (click to enable)'
            }
            className={`nb-press inline-flex items-center justify-center gap-1 whitespace-nowrap px-2 py-0.5 text-[10px] uppercase shadow-[2px_2px_0_#2C3038] lg:gap-1.5 lg:px-2.5 lg:py-1 lg:text-[11px] ${
              soundEnabled
                ? 'bg-[#F3E8B8] text-[#1E293B]'
                : 'bg-[#FCFBF8] text-[#475569]'
            }`}
          >
            {soundEnabled ? (
              <Volume2 className="h-3 w-3 shrink-0 lg:h-3.5 lg:w-3.5" aria-hidden="true" />
            ) : (
              <VolumeX className="h-3 w-3 shrink-0 lg:h-3.5 lg:w-3.5" aria-hidden="true" />
            )}
            SOUND
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="nb-press inline-flex items-center justify-center gap-1 whitespace-nowrap bg-[#FCFBF8] px-2 py-0.5 text-[10px] text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#F3E8B8] lg:gap-1.5 lg:px-3 lg:py-1 lg:text-xs"
          >
            <Upload className="h-3 w-3 shrink-0 lg:h-3.5 lg:w-3.5" aria-hidden="true" />
            Add File
          </button>

          <button
            type="button"
            onClick={() => void importFromClipboardNow()}
            className="nb-press nb-button-primary inline-flex items-center justify-center gap-1 whitespace-nowrap px-2 py-0.5 text-[10px] lg:gap-1.5 lg:px-3 lg:py-1 lg:text-xs"
          >
            <ClipboardPaste className="h-3 w-3 shrink-0 lg:h-3.5 lg:w-3.5" aria-hidden="true" />
            Import Clip
          </button>
        </div>
      </header>

      {/* Search & Filter Bar */}
      <div className="border-b-2 border-[#2C3038] bg-[#F5F3EE] px-4 py-3">
        <div className="relative flex items-center">
          <Search
            className="pointer-events-none absolute left-3.5 h-4 w-4 text-[#475569]"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search clips, filenames, or tags. Paste images, files, or text with ${isWindows ? 'Ctrl+V' : 'Cmd+V'}.`}
            aria-label="Search clips, filenames, and tags"
            className="w-full border-2 border-[#2C3038] bg-[#FCFBF8] py-2 pl-10 pr-16 text-sm font-medium text-[#1E293B] shadow-[3px_3px_0_#2C3038] placeholder:text-[#64748B]"
          />
          <kbd className="pointer-events-none absolute right-3 border-2 border-[#2C3038] bg-[#EAE6DC] px-1.5 py-0.5 text-[11px] font-bold text-[#1E293B]">
            {modPrefix}K
          </kbd>
        </div>

        <div
          onWheel={(e) => {
            if (
              window.innerWidth < 1024 &&
              Math.abs(e.deltaY) > Math.abs(e.deltaX)
            ) {
              e.currentTarget.scrollLeft += e.deltaY;
            }
          }}
          className="no-scrollbar mt-2.5 flex flex-nowrap items-center gap-2 overflow-x-auto pb-1 lg:flex-wrap lg:overflow-x-visible lg:pb-0"
        >
          {(['all', ...orderedVisibleCategories] as const).map(
            (cat) => {
              const active = activeCategory === cat;
              const isMoveMode = moveClipIds.length > 0;
              const isTargetable = isMoveMode && cat !== 'all';
              const customCat = customCategories.find((c) => c.id === cat);
              const isDeletable = isDeletingCategory;
              const isReorderable =
                cat !== 'all' && !isMoveMode && !isDeletingCategory;
              const catIdx = orderedVisibleCategories.indexOf(cat);
              const fromIdx = draggedCategory
                ? orderedVisibleCategories.indexOf(draggedCategory)
                : -1;
              const showGapBefore =
                cat !== 'all' &&
                Boolean(draggedCategory) &&
                dropInsertIndex === catIdx &&
                dropInsertIndex !== fromIdx &&
                dropInsertIndex !== fromIdx + 1;
              const displayLabel =
                cat === 'all'
                  ? 'All'
                  : getCategoryMeta(cat, customCategories).label;
              const buttonText =
                cat === 'all' ? `All (${clips.length})` : displayLabel;

              const commitDrop = () => {
                if (!draggedCategory || dropInsertIndex === null) return;
                const from = orderedVisibleCategories.indexOf(draggedCategory);
                if (from !== -1) {
                  const next = [...orderedVisibleCategories];
                  next.splice(from, 1);
                  const adjusted =
                    from < dropInsertIndex
                      ? dropInsertIndex - 1
                      : dropInsertIndex;
                  next.splice(adjusted, 0, draggedCategory);
                  setCategoryOrder(next);
                }
                setDraggedCategory(null);
                setDropInsertIndex(null);
              };

              return (
                <Fragment key={cat}>
                  {showGapBefore && (
                    <span
                      onDragOver={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        commitDrop();
                      }}
                      className="inline-flex h-7 w-14 items-center justify-center border-2 border-dashed border-[#2C3038] bg-[#F3E8B8]/70 text-[10px] font-bold uppercase text-[#475569] transition-all duration-150"
                    >
                      Drop
                    </span>
                  )}
                  <button
                    type="button"
                    draggable={isReorderable}
                    onDragStart={(e) => {
                      if (!isReorderable) return;
                      e.stopPropagation();
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', cat);
                      setDraggedCategory(cat);
                    }}
                    onDragOver={(e) => {
                      if (!isReorderable || !draggedCategory || draggedCategory === cat) {
                        return;
                      }
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = 'move';
                      const rect = e.currentTarget.getBoundingClientRect();
                      const isRightHalf = e.clientX >= rect.left + rect.width / 2;
                      const nextIdx = isRightHalf ? catIdx + 1 : catIdx;
                      if (dropInsertIndex !== nextIdx) {
                        setDropInsertIndex(nextIdx);
                      }
                    }}
                    onDrop={(e) => {
                      if (!isReorderable || !draggedCategory) return;
                      e.preventDefault();
                      e.stopPropagation();
                      commitDrop();
                    }}
                    onDragEnd={() => {
                      setDraggedCategory(null);
                      setDropInsertIndex(null);
                    }}
                    disabled={isMoveMode && cat === 'all'}
                    onClick={() => {
                      if (isDeletingCategory) {
                        setDeleteCategoryTarget({
                          id: cat,
                          label: displayLabel,
                          isCustom: Boolean(customCat),
                        });
                        return;
                      }
                      if (isTargetable) {
                        const idList = [...moveClipIds];
                        const idSet = new Set(idList);
                        const movedCount = idList.length;
                        if (isElectron && window.electronAPI?.patchClips) {
                          skipNextFullSaveRef.current = true;
                          void window.electronAPI.patchClips({
                            ids: idList,
                            category: cat,
                          });
                        }
                        setClips((prev) =>
                          prev.map((c) =>
                            idSet.has(c.id) ? { ...c, category: cat } : c,
                          ),
                        );
                        if (activeCategory !== 'all' && activeCategory !== cat) {
                          setSelectedIds((prev) =>
                            prev.filter((id) => !idSet.has(id)),
                          );
                          if (selectedId && idSet.has(selectedId)) {
                            setSelectedId(null);
                          }
                        }
                        setMoveClipIds([]);
                        showActionToast(
                          movedCount > 1
                            ? `Moved ${movedCount} clips to ${displayLabel}`
                            : `Moved to ${displayLabel}`,
                        );
                        return;
                      }
                      setActiveCategory(cat);
                      setSelectedIds([]);
                      setMoveClipIds([]);
                    }}
                    aria-pressed={active}
                    className={`nb-press shrink-0 whitespace-nowrap px-2.5 py-1 text-xs uppercase transition-transform duration-150 ${
                      draggedCategory === cat
                        ? 'opacity-35 cursor-grabbing'
                        : isDeletable
                          ? 'bg-[#F4C7C3] text-[#1E293B] ring-2 ring-[#2C3038] ring-offset-1 shadow-[3px_3px_0_#2C3038] hover:bg-[#efaba5]'
                          : isTargetable
                            ? 'bg-[#F3E8B8] text-[#1E293B] ring-2 ring-[#1E293B] ring-offset-1 shadow-[3px_3px_0_#2C3038] hover:bg-[#CBE4D3]'
                            : isMoveMode && cat === 'all'
                              ? 'bg-[#EAE6DC] text-[#64748B] opacity-50 shadow-none'
                              : active
                                ? 'bg-[#1E293B] text-[#FCFBF8] shadow-[2px_2px_0_#64748B]'
                                : 'bg-[#FCFBF8] text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#F3E8B8]'
                    } ${isReorderable ? 'cursor-grab' : ''}`}
                  >
                    {buttonText}
                  </button>
                </Fragment>
              );
            },
          )}

          {draggedCategory &&
            dropInsertIndex === orderedVisibleCategories.length &&
            dropInsertIndex !==
              orderedVisibleCategories.indexOf(draggedCategory) + 1 && (
              <span
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const from = orderedVisibleCategories.indexOf(draggedCategory);
                  if (from !== -1) {
                    const next = [...orderedVisibleCategories];
                    next.splice(from, 1);
                    next.push(draggedCategory);
                    setCategoryOrder(next);
                  }
                  setDraggedCategory(null);
                  setDropInsertIndex(null);
                }}
                className="inline-flex h-7 w-14 items-center justify-center border-2 border-dashed border-[#2C3038] bg-[#F3E8B8]/70 text-[10px] font-bold uppercase text-[#475569] transition-all duration-150"
              >
                Drop
              </span>
            )}

          {isCreatingCategory ? (
            <form
              className="inline-flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                handleCreateCustomCategory();
              }}
            >
              <input
                ref={newCategoryInputRef}
                type="text"
                value={newCategoryName}
                onChange={(e) => setNewCategoryName(e.target.value)}
                placeholder="Type name..."
                maxLength={24}
                aria-label="New custom clip type name"
                className="w-28 border-2 border-[#2C3038] bg-[#FCFBF8] px-2 py-0.5 text-xs font-bold text-[#1E293B] shadow-[2px_2px_0_#2C3038] placeholder:text-[#64748B]"
              />
              <button
                type="submit"
                className="nb-press bg-[#CBE4D3] px-2 py-0.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsCreatingCategory(false);
                  setNewCategoryName('');
                }}
                aria-label="Cancel new clip type"
                className="nb-press bg-[#F4C7C3] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </form>
          ) : (
            <div className="inline-flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setIsDeletingCategory(false);
                  setIsCreatingCategory(true);
                }}
                title={`Create custom clip type (${modPrefix}T)`}
                aria-label="Create custom clip type"
                className="nb-press inline-flex items-center gap-1 bg-[#F3E8B8] px-2 py-1 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#CBE4D3]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoveClipIds([]);
                  setIsDeletingCategory((v) => !v);
                }}
                aria-pressed={isDeletingCategory}
                title={
                  isDeletingCategory
                    ? 'Cancel delete mode (Esc)'
                    : 'Delete clips by clip type'
                }
                aria-label="Delete clips by clip type"
                className={`nb-press inline-flex items-center gap-1 px-2 py-1 text-xs uppercase shadow-[2px_2px_0_#2C3038] ${
                  isDeletingCategory
                    ? 'bg-[#F4C7C3] text-[#1E293B]'
                    : 'bg-[#FCFBF8] text-[#1E293B] hover:bg-[#F4C7C3]'
                }`}
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {isDeletingCategory && (
            <span className="ml-1 inline-flex items-center gap-1.5 border-2 border-[#2C3038] bg-[#F4C7C3] px-2 py-0.5 text-[11px] font-bold uppercase text-[#1E293B]">
              Pick a clip type to delete
            </span>
          )}

          {moveClipIds.length > 0 && (
            <span className="ml-1 inline-flex items-center gap-1.5 border-2 border-[#2C3038] bg-[#CBDDF0] px-2 py-0.5 text-[11px] font-bold uppercase text-[#1E293B]">
              {moveClipIds.length > 1
                ? `Pick a clip type to move ${moveClipIds.length} clips`
                : 'Pick a clip type to move'}
            </span>
          )}
        </div>

        {isCreatingCategory && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-2 border-[#2C3038] bg-[#EAE6DC] px-2.5 py-2">
            <span className="mr-1 text-[11px] font-bold uppercase text-[#475569]">
              TYPES:
            </span>
            {BUILTIN_CATEGORIES.map((builtinId) => {
              const meta = CATEGORY_META[builtinId];
              const isSelectedType = newCategoryBaseType === builtinId;
              return (
                <button
                  key={builtinId}
                  type="button"
                  onClick={() => handleTypeTemplateClick(builtinId)}
                  title={
                    newCategoryName.trim()
                      ? `Use ${meta.label} as the type for "${newCategoryName.trim()}"`
                      : `Create/restore "${meta.label}" clip folder`
                  }
                  className={`nb-press inline-flex items-center gap-1 px-2 py-0.5 text-[11px] uppercase shadow-[2px_2px_0_#2C3038] ${
                    isSelectedType
                      ? 'bg-[#1E293B] text-[#FCFBF8]'
                      : 'bg-[#FCFBF8] text-[#1E293B] hover:bg-[#F3E8B8]'
                  }`}
                >
                  <CategoryIcon category={builtinId} />
                  {meta.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Main Split Pane */}
      <main className="grid min-h-0 flex-1 grid-cols-[minmax(175px,29%)_minmax(0,1fr)] grid-rows-1 lg:grid-cols-12">
        {/* Left List */}
        <section
          aria-label="Clip history"
          className="overflow-y-auto border-r-2 border-[#2C3038] bg-[#F5F3EE] p-2 lg:col-span-5 lg:p-3"
        >
          {filteredClips.length === 0 ? (
            <div className="flex h-full min-h-[180px] flex-col items-center justify-center border-2 border-dashed border-[#2C3038] bg-[#FCFBF8] px-6 text-center text-[#1E293B]">
              <ClipboardPaste
                className="mb-2 h-8 w-8 text-[#475569]"
                aria-hidden="true"
              />
              <p className="text-sm font-bold uppercase">No clips found</p>
              <p className="mt-1 text-xs text-[#475569]">
                Copy text, screenshots, or files, or drag and drop files here.
              </p>
            </div>
          ) : (
            <ul ref={clipListRef} className="space-y-2">
              {filteredClips.map((clip) => {
                const isSelected = selectedClip?.id === clip.id;
                const isMultiSelected =
                  isMultiSelectActive &&
                  multiSelectedClips.some((c) => c.id === clip.id);
                const meta = getCategoryMeta(clip.category, customCategories);
                const secret = isClipSecret(clip, customCategories);
                const rawPreview = secret
                  ? getClipMaskedDisplay(clip)
                  : clip.content;
                const compactPreview = rawPreview.replace(/\s+/g, ' ').trim();
                const preview =
                  compactPreview.length > 140
                    ? `${compactPreview.slice(0, 140)}…`
                    : compactPreview;

                return (
                  <li key={clip.id} data-clip-id={clip.id} className="overflow-hidden">
                    <div
                      role="button"
                      tabIndex={0}
                      draggable
                      onDragStart={(e) =>
                        handleClipDragStart(
                          e,
                          clip,
                          customCategories,
                          multiSelectedClips,
                        )
                      }
                      onClick={(e) => handleSelectClip(clip.id, e)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleSelectClip(clip.id, e);
                        }
                      }}
                      aria-current={isSelected ? 'true' : undefined}
                      aria-selected={isSelected || isMultiSelected}
                      className={`nb-press w-full cursor-grab select-none overflow-hidden p-2 text-left font-normal active:cursor-grabbing lg:p-3 ${
                        isSelected
                          ? 'bg-[#F3E8B8] shadow-[4px_4px_0_#2C3038]'
                          : isMultiSelected
                            ? 'bg-[#F3E8B8] shadow-[3px_3px_0_#2C3038]'
                            : 'bg-[#FCFBF8] hover:bg-[#EAE6DC]/60'
                      }`}
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          {isMultiSelectActive && (isSelected || isMultiSelected) && (
                            <span
                              className="inline-flex h-4 w-4 shrink-0 items-center justify-center border-2 border-[#2C3038] bg-[#1E293B] text-[#FCFBF8]"
                              aria-hidden="true"
                            >
                              <Check className="h-2.5 w-2.5" />
                            </span>
                          )}
                          <span
                            className={`inline-flex shrink-0 items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase ${meta.badgeClass}`}
                          >
                            <CategoryIcon
                              category={clip.category}
                              customCategories={customCategories}
                            />
                            {meta.label}
                          </span>
                          {clip.title && (
                            <span className="truncate text-xs font-bold text-[#1E293B]">
                              {clip.title}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] font-bold text-[#475569]">
                          {clip.pinned && (
                            <span
                              className="inline-flex items-center border-2 border-[#2C3038] bg-[#F3E8B8] p-0.5"
                              title="Pinned"
                            >
                              <Pin
                                className="h-3 w-3 text-[#1E293B]"
                                aria-label="Pinned"
                              />
                            </span>
                          )}
                          <span>{formatRelativeTime(clip.createdAt)}</span>
                        </div>
                      </div>

                      {secret && clip.kind !== 'text' ? (
                        <p className="truncate font-mono text-xs font-bold text-[#1E293B]">
                          •••••••••••• · Hidden Secret{' '}
                          {clip.kind === 'image' ? 'Image' : 'File'}
                        </p>
                      ) : clip.kind === 'image' && clip.media?.dataUrl ? (
                        <div className="flex items-center gap-3">
                          <img
                            src={clip.media.dataUrl}
                            alt={clip.media.fileName}
                            width={56}
                            height={44}
                            decoding="async"
                            draggable={false}
                            className="h-11 w-14 shrink-0 border-2 border-[#2C3038] object-cover"
                          />
                          <div className="min-w-0">
                            <p className="truncate text-xs font-bold text-[#1E293B]">
                              {clip.media.fileName}
                            </p>
                            <p className="text-[11px] font-medium text-[#475569]">
                              {clip.media.width && clip.media.height
                                ? `${clip.media.width}×${clip.media.height} · `
                                : ''}
                              {formatBytes(clip.media.sizeBytes)}
                            </p>
                          </div>
                        </div>
                      ) : clip.kind === 'file' && clip.media ? (
                        <div className="flex items-center gap-3">
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center border-2 border-[#2C3038] bg-[#CBDDF0] text-[#1E293B]">
                            <FileIcon className="h-4 w-4" aria-hidden="true" />
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-xs font-bold text-[#1E293B]">
                              {clip.media.fileName}
                            </p>
                            <p className="text-[11px] font-medium text-[#475569]">
                              {formatBytes(clip.media.sizeBytes)}
                            </p>
                          </div>
                        </div>
                      ) : (
                        <p className="line-clamp-2 max-h-[40px] overflow-hidden break-words font-mono text-xs leading-relaxed text-[#1E293B]">
                          {preview}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Right Inspector */}
        <section
          aria-label="Clip inspector"
          className="flex min-h-0 min-w-0 flex-col bg-[#F5F3EE] p-2.5 lg:col-span-7 lg:p-4"
        >
          {selectedClip ? (
            <>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  {editingTitleId === selectedClip.id ? (
                    <form
                      className="flex min-w-[160px] flex-1 items-center gap-1"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = titleDraft.trim();
                        if (isElectron && window.electronAPI?.patchClips) {
                          skipNextFullSaveRef.current = true;
                          void window.electronAPI.patchClips({
                            ids: [selectedClip.id],
                            title: trimmed || null,
                          });
                        }
                        setClips((prev) =>
                          prev.map((c) =>
                            c.id === selectedClip.id
                              ? { ...c, title: trimmed || undefined }
                              : c,
                          ),
                        );
                        setEditingTitleId(null);
                        setTitleDraft('');
                      }}
                    >
                      <input
                        ref={titleInputRef}
                        type="text"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        placeholder="Add title / remark..."
                        maxLength={60}
                        aria-label="Clip title or remark"
                        className="min-w-0 flex-1 border-2 border-[#2C3038] bg-[#FCFBF8] px-2 py-0.5 text-xs font-bold text-[#1E293B] shadow-[2px_2px_0_#2C3038] placeholder:text-[#64748B]"
                      />
                      <button
                        type="submit"
                        className="nb-press shrink-0 bg-[#CBE4D3] px-2 py-0.5 text-xs uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingTitleId(null);
                          setTitleDraft('');
                        }}
                        aria-label="Cancel title edit"
                        className="nb-press shrink-0 bg-[#F4C7C3] p-1 text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTitleId(selectedClip.id);
                        setTitleDraft(selectedClip.title ?? '');
                      }}
                      title="Add or edit title / remark for this clip"
                      className={`nb-press inline-flex min-w-[80px] max-w-full flex-1 items-center gap-1.5 bg-[#FCFBF8] px-2.5 py-1 text-left text-xs shadow-[2px_2px_0_#2C3038] hover:bg-[#EAE6DC]/60 ${
                        selectedClip.title ? 'text-[#1E293B]' : 'text-[#475569]'
                      }`}
                    >
                      <Pencil className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="truncate">
                        {selectedClip.title || 'Add Title'}
                      </span>
                    </button>
                  )}
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 px-2.5 py-1 text-xs font-bold uppercase ${getCategoryMeta(selectedClip.category, customCategories).badgeClass}`}
                  >
                    <CategoryIcon category={selectedClip.category} />
                    {getCategoryMeta(selectedClip.category, customCategories).label}
                  </span>
                </div>

                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      isMultiSelectActive
                        ? handleTogglePinMultiple(multiSelectedClips)
                        : handleTogglePin(selectedClip.id)
                    }
                    aria-label={selectedClip.pinned ? 'Unpin clip' : 'Pin clip'}
                    aria-pressed={Boolean(selectedClip.pinned)}
                    title={selectedClip.pinned ? 'Unpin clip' : 'Pin clip'}
                    className={`nb-press p-1.5 shadow-[2px_2px_0_#2C3038] ${
                      selectedClip.pinned
                        ? 'bg-[#F3E8B8] text-[#1E293B]'
                        : 'bg-[#FCFBF8] text-[#1E293B] hover:bg-[#F3E8B8]'
                    }`}
                  >
                    <Pin className="h-4 w-4" aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      isMultiSelectActive
                        ? void handleCopyMultiple(multiSelectedClips)
                        : void handleCopyItem(selectedClip)
                    }
                    className="nb-press inline-flex items-center gap-1.5 bg-[#CBE4D3] px-3 py-1.5 text-xs text-[#1E293B] shadow-[2px_2px_0_#2C3038] hover:bg-[#F3E8B8]"
                  >
                    {copiedId === selectedClip.id ? (
                      <>
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        {isMultiSelectActive
                          ? `Copy (${multiSelectedClips.length})`
                          : selectedClip.kind === 'image'
                            ? 'Copy Image'
                            : selectedClip.kind === 'file'
                              ? 'Copy File'
                              : 'Copy'}
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const targets = isMultiSelectActive
                        ? multiSelectedClips.map((c) => c.id)
                        : [selectedClip.id];
                      setMoveClipIds((prev) =>
                        prev.length === targets.length &&
                        targets.every((id) => prev.includes(id))
                          ? []
                          : targets,
                      );
                    }}
                    aria-pressed={moveClipIds.length > 0}
                    title={
                      moveClipIds.length > 0
                        ? 'Cancel move (Esc)'
                        : `Move clip to another clip type (${modPrefix}E)`
                    }
                    className={`nb-press inline-flex items-center gap-1.5 px-3 py-1.5 text-xs uppercase shadow-[2px_2px_0_#2C3038] ${
                      moveClipIds.length > 0
                        ? 'bg-[#1E293B] text-[#FCFBF8]'
                        : 'bg-[#CBDDF0] text-[#1E293B] hover:bg-[#F3E8B8]'
                    }`}
                  >
                    <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    {moveClipIds.length > 0 ? 'Cancel' : 'MOVE'}
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      requestDeleteClips(
                        isMultiSelectActive ? multiSelectedClips : [selectedClip],
                      )
                    }
                    aria-label="Delete clip"
                    title={`Delete clip (${modPrefix}X)`}
                    className="nb-press bg-[#F4C7C3] p-1.5 text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {/* Privacy Guard Banner */}
              {isClipSecret(selectedClip, customCategories) && (
                <div className="mb-3 flex items-center justify-between gap-3 border-2 border-[#2C3038] bg-[#F4C7C3] px-3.5 py-2.5 text-xs font-bold text-[#1E293B] shadow-[3px_3px_0_#2C3038]">
                  <div className="flex items-center gap-2">
                    <ShieldAlert
                      className="h-4 w-4 shrink-0 text-[#1E293B]"
                      aria-hidden="true"
                    />
                    <span>
                      <strong>Privacy Guard:</strong>{' '}
                      {selectedClip.privacyReason ?? 'Secret clip'} — masked
                      and blocked from external AI APIs.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setRevealedIds((prev) => ({
                        ...prev,
                        [selectedClip.id]: !prev[selectedClip.id],
                      }))
                    }
                    className="nb-press inline-flex shrink-0 items-center gap-1 bg-[#FCFBF8] px-2.5 py-1 text-[11px] uppercase text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                  >
                    {isRevealed ? (
                      <>
                        <EyeOff className="h-3 w-3" aria-hidden="true" /> Hide
                      </>
                    ) : (
                      <>
                        <Eye className="h-3 w-3" aria-hidden="true" /> Reveal
                      </>
                    )}
                  </button>
                </div>
              )}

              {/* Content Viewer: Image / File / Text */}
              {isClipSecret(selectedClip, customCategories) &&
              !isRevealed &&
              selectedClip.kind !== 'text' ? (
                <div className="nb-card flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center shadow-[4px_4px_0_#2C3038]">
                  <div className="mb-3 flex h-14 w-14 items-center justify-center border-2 border-[#2C3038] bg-[#F4C7C3] text-[#1E293B] shadow-[3px_3px_0_#2C3038]">
                    <KeyRound className="h-7 w-7" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-bold uppercase text-[#1E293B]">
                    Hidden Secret{' '}
                    {selectedClip.kind === 'image' ? 'Image' : 'File'}
                  </p>
                  <p className="mt-1 font-mono text-xs font-bold text-[#475569]">
                    ••••••••••••
                  </p>
                </div>
              ) : selectedClip.kind === 'image' && selectedClip.media ? (
                <div
                  draggable
                  onDragStart={(e) =>
                    handleClipDragStart(e, selectedClip, customCategories)
                  }
                  className="nb-card flex min-h-0 flex-1 cursor-grab flex-col items-center justify-center overflow-hidden p-4 shadow-[4px_4px_0_#2C3038] active:cursor-grabbing"
                >
                  <div className="flex min-h-0 w-full flex-1 items-center justify-center">
                    {selectedClip.media.dataUrl ? (
                      <img
                        src={selectedClip.media.dataUrl}
                        alt={selectedClip.media.fileName}
                        className="max-h-full max-w-full border-2 border-[#2C3038] object-contain"
                      />
                    ) : (
                      <p className="text-xs font-bold text-[#1E293B]">
                        Preview unavailable
                      </p>
                    )}
                  </div>
                  <div className="mt-3 flex shrink-0 flex-wrap items-center gap-2 border-2 border-[#2C3038] bg-[#F3E8B8] px-3 py-1 text-xs font-bold text-[#1E293B]">
                    <span>{selectedClip.media.fileName}</span>
                    <span>·</span>
                    <span>{formatBytes(selectedClip.media.sizeBytes)}</span>
                    {selectedClip.media.width && selectedClip.media.height && (
                      <>
                        <span>·</span>
                        <span>
                          {selectedClip.media.width}×{selectedClip.media.height}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              ) : selectedClip.kind === 'file' && selectedClip.media ? (
                <div
                  draggable
                  onDragStart={(e) =>
                    handleClipDragStart(e, selectedClip, customCategories)
                  }
                  className="nb-card flex min-h-0 flex-1 cursor-grab flex-col items-center justify-center p-6 text-center shadow-[4px_4px_0_#2C3038] active:cursor-grabbing"
                >
                  <div className="mb-3 flex h-14 w-14 items-center justify-center border-2 border-[#2C3038] bg-[#CBDDF0] text-[#1E293B] shadow-[3px_3px_0_#2C3038]">
                    <FileIcon className="h-7 w-7" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-bold text-[#1E293B]">
                    {selectedClip.media.fileName}
                  </p>
                  <p className="mt-1 text-xs font-bold text-[#475569]">
                    {selectedClip.media.mimeType} ·{' '}
                    {formatBytes(selectedClip.media.sizeBytes)}
                  </p>
                  {selectedClip.media.localPath && (
                    <p className="mt-3 max-w-md truncate border-2 border-[#2C3038] bg-[#F3E8B8] px-3 py-1 font-mono text-[11px] font-bold text-[#1E293B]">
                      {selectedClip.media.localPath}
                    </p>
                  )}
                </div>
              ) : getCategoryBaseType(
                  selectedClip.category,
                  customCategories,
                ) === 'code' ? (
                <div
                  className={`min-h-0 flex-1 overflow-auto border-2 border-[#2C3038] p-4 shadow-[4px_4px_0_#2C3038] ${
                    codeTheme === 'dark'
                      ? 'bg-[#161922] text-[#E2E8F0]'
                      : 'bg-[#FCFBF8] text-[#1E293B]'
                  }`}
                >
                  <pre
                    style={{ fontFamily: 'inherit' }}
                    className="m-0 text-xs font-bold leading-relaxed"
                  >
                    {(isClipSecret(selectedClip, customCategories) &&
                    !isRevealed
                      ? getClipMaskedDisplay(selectedClip)
                      : selectedClip.content
                    )
                      .split('\n')
                      .map((line, lineIdx) => (
                        <div key={lineIdx} className="flex">
                          <span
                            aria-hidden="true"
                            className={`mr-4 inline-block w-7 shrink-0 select-none text-right text-[11px] ${
                              codeTheme === 'dark'
                                ? 'text-[#475569]'
                                : 'text-[#94A3B8]'
                            }`}
                          >
                            {lineIdx + 1}
                          </span>
                          <code
                            style={{ fontFamily: 'inherit' }}
                            className="min-w-0 flex-1 whitespace-pre-wrap break-words"
                          >
                            {tokenizeCodeLine(line).map((tok, tokIdx) => (
                              <span
                                key={tokIdx}
                                className={CODE_TOKEN_CLASSES[codeTheme][tok.type]}
                              >
                                {tok.value}
                              </span>
                            ))}
                          </code>
                        </div>
                      ))}
                  </pre>
                </div>
              ) : (
                <pre
                  draggable
                  onDragStart={(e) =>
                    handleClipDragStart(e, selectedClip, customCategories)
                  }
                  className="nb-card min-h-0 flex-1 cursor-grab overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed text-[#1E293B] shadow-[4px_4px_0_#2C3038] active:cursor-grabbing"
                >
                  {isClipSecret(selectedClip, customCategories) && !isRevealed
                    ? getClipMaskedDisplay(selectedClip)
                    : selectedClip.content}
                </pre>
              )}

              {/* Media File Actions & Status Toast */}
              {(
                (selectedClip.kind === 'text' &&
                  getCategoryBaseType(
                    selectedClip.category,
                    customCategories,
                  ) === 'code') ||
                ((selectedClip.kind === 'image' ||
                  selectedClip.kind === 'file') &&
                  Boolean(
                    (isElectron && selectedClip.media?.localPath) ||
                      selectedClip.media?.dataUrl,
                  )) ||
                Boolean(statusMessage || actionToast)
              ) && (
                <div className="mt-4 flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-t-2 border-[#2C3038] pt-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedClip.kind === 'text' &&
                      getCategoryBaseType(
                        selectedClip.category,
                        customCategories,
                      ) === 'code' && (
                        <button
                          type="button"
                          onClick={() =>
                            setCodeTheme((prev) =>
                              prev === 'dark' ? 'light' : 'dark',
                            )
                          }
                          aria-pressed={codeTheme === 'dark'}
                          title={
                            codeTheme === 'dark'
                              ? 'Switch code view to White mode'
                              : 'Switch code view to Dark terminal mode'
                          }
                          className={`nb-press inline-flex items-center gap-1.5 px-3 py-1.5 text-xs uppercase shadow-[2px_2px_0_#2C3038] ${
                            codeTheme === 'dark'
                              ? 'bg-[#1E293B] text-[#FCFBF8] hover:bg-[#334155]'
                              : 'bg-[#FCFBF8] text-[#1E293B] hover:bg-[#F3E8B8]'
                          }`}
                        >
                          {codeTheme === 'dark' ? (
                            <>
                              <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                              Dark Mode
                            </>
                          ) : (
                            <>
                              <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                              White Mode
                            </>
                          )}
                        </button>
                      )}
                    {(selectedClip.kind === 'image' ||
                      selectedClip.kind === 'file') && (
                      <>
                        {isElectron && selectedClip.media?.localPath && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                void window.electronAPI?.showInFinder(
                                  selectedClip.media!.localPath!,
                                )
                              }
                              className="nb-press inline-flex items-center gap-1.5 bg-[#F3E8B8] px-3 py-1.5 text-xs text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                            >
                              <FolderOpen
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              Show in Finder
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void window.electronAPI?.openFile(
                                  selectedClip.media!.localPath!,
                                )
                              }
                              className="nb-press inline-flex items-center gap-1.5 bg-[#CBDDF0] px-3 py-1.5 text-xs text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                            >
                              <ExternalLink
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              Open File
                            </button>
                          </>
                        )}
                        {selectedClip.media?.dataUrl && (
                          <a
                            href={selectedClip.media.dataUrl}
                            download={selectedClip.media.fileName}
                            className="nb-press inline-flex items-center gap-1.5 bg-[#CBE4D3] px-3 py-1.5 text-xs text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            Download Copy
                          </a>
                        )}
                      </>
                    )}
                  </div>
                  {(statusMessage || actionToast) && (
                    <span
                      role="status"
                      className="border-2 border-[#2C3038] bg-[#CBE4D3] px-2 py-0.5 text-xs font-bold text-[#1E293B]"
                    >
                      {actionToast ?? statusMessage}
                    </span>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="relative flex h-full items-center justify-center border-2 border-dashed border-[#2C3038] bg-[#FCFBF8] text-sm font-bold uppercase text-[#1E293B]">
              <span>Select a clip to inspect</span>
              {(statusMessage || actionToast) && (
                <span
                  role="status"
                  className="absolute bottom-4 right-4 border-2 border-[#2C3038] bg-[#CBE4D3] px-2.5 py-1 text-xs font-bold normal-case text-[#1E293B] shadow-[2px_2px_0_#2C3038]"
                >
                  {actionToast ?? statusMessage}
                </span>
              )}
            </div>
          )}
        </section>
      </main>

      {/* Footer Keyboard Hints */}
      <footer className="no-scrollbar flex flex-nowrap items-center gap-3 overflow-x-auto whitespace-nowrap border-t-2 border-[#2C3038] bg-[#EAE6DC] px-4 py-1.5 text-[11px] font-bold text-[#475569]">
        <div className="flex flex-nowrap items-center gap-3">
          <span>↑↓ Navigate</span>
          <span>↵ / {modPrefix}C Copy</span>
          <span>{modPrefix}X Delete</span>
          <span>{modPrefix}K Search</span>
          <span>{modPrefix}V / Drop Files</span>
          <span>{modPrefix}E Move</span>
          <span>{modPrefix}T New Type</span>
          {isElectron && (
            <>
              <span>
                {(isWindows
                  ? shortcutConfig.toggleShortcut
                      .replace(/CmdOrCtrl/gi, 'Ctrl')
                      .replace(/Control|Ctrl/gi, 'Ctrl')
                      .replace(/Super|Cmd|Command/gi, 'Win')
                      .replace(/Alt|Option/gi, 'Alt')
                      .replace(/Shift/gi, 'Shift')
                  : shortcutConfig.toggleShortcut
                      .replace(/CmdOrCtrl/gi, '⌘')
                      .replace(/Super|Cmd|Command/gi, '⌘')
                      .replace(/Control|Ctrl/gi, '⌃')
                      .replace(/Alt|Option/gi, '⌥')
                      .replace(/Shift/gi, '⇧')
                      .replace(/\+/g, ''))}{' '}
                Toggle Window
              </span>
              <span>
                {(isWindows
                  ? shortcutConfig.drawerShortcut
                      .replace(/CmdOrCtrl/gi, 'Ctrl')
                      .replace(/Control|Ctrl/gi, 'Ctrl')
                      .replace(/Super|Cmd|Command/gi, 'Win')
                      .replace(/Alt|Option/gi, 'Alt')
                      .replace(/Shift/gi, 'Shift')
                  : shortcutConfig.drawerShortcut
                      .replace(/CmdOrCtrl/gi, '⌘')
                      .replace(/Super|Cmd|Command/gi, '⌘')
                      .replace(/Control|Ctrl/gi, '⌃')
                      .replace(/Alt|Option/gi, '⌥')
                      .replace(/Shift/gi, '⇧')
                      .replace(/\+/g, ''))}{' '}
                Quick Popup
              </span>
            </>
          )}
        </div>
      </footer>
    </div>
  );
}

export default App;
