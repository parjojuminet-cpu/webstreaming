import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ClipboardPaste,
  Download,
  ExternalLink,
  Film,
  FolderDown,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  CATEGORY_LABELS_ID,
  formatDuration,
  formatReleasePrice,
  isFreeContent,
} from '../i18n/translations';
import {
  extractMaterialFromLink,
  fetchMyServerEntitlements,
  resolveRegisteredVideoMaterial,
  type MaterialDownloadVariant,
  type MaterialExtractionResponse,
} from '../services/streamService';
import type { ContentItem, CurrencyCode, LocaleCode } from '../types/vyora';
import { Button } from '../components/ui/Button';
import { MediaImage } from '../components/ui/MediaImage';

interface ContentMaterialsPageProps {
  catalog: ContentItem[];
  locale: LocaleCode;
  currency: CurrencyCode;
  preselectedVideoId?: string;
  onSelectContent: (item: ContentItem) => void;
  onRequestUnlock: (item: ContentItem) => void;
}

type MaterialTab = 'link' | 'registered';

interface RecentMaterialLinkItem {
  url: string;
  title: string;
  platformLabel: string;
  savedAtIso: string;
}

const RECENT_LINKS_STORAGE_KEY = 'deloken_recent_material_links_v1';

function readRecentMaterialLinks(): RecentMaterialLinkItem[] {
  try {
    const raw = window.localStorage.getItem(RECENT_LINKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is RecentMaterialLinkItem =>
          Boolean(x) &&
          typeof (x as RecentMaterialLinkItem).url === 'string' &&
          typeof (x as RecentMaterialLinkItem).title === 'string'
      )
      .slice(0, 5);
  } catch {
    return [];
  }
}

function saveRecentMaterialLinks(items: RecentMaterialLinkItem[]): void {
  try {
    window.localStorage.setItem(RECENT_LINKS_STORAGE_KEY, JSON.stringify(items.slice(0, 5)));
  } catch {
    // Ignore storage quota errors
  }
}

function isSafeHttpsHref(raw?: string): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatFileSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClipDuration(seconds?: number): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const ContentMaterialsPage: React.FC<ContentMaterialsPageProps> = ({
  catalog,
  locale,
  currency,
  preselectedVideoId = '',
  onSelectContent,
  onRequestUnlock,
}) => {
  const { firebaseUser } = useAuth();
  const [activeTab, setActiveTab] = useState<MaterialTab>(
    preselectedVideoId ? 'registered' : 'link'
  );

  // External link extraction state
  const [linkInput, setLinkInput] = useState('');
  const [extractingLink, setExtractingLink] = useState(false);
  const [linkResult, setLinkResult] = useState<MaterialExtractionResponse | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [recentLinks, setRecentLinks] = useState<RecentMaterialLinkItem[]>(() =>
    readRecentMaterialLinks()
  );

  // Registered catalog download state
  const [catalogSearch, setCatalogSearch] = useState('');
  const [accessFilter, setAccessFilter] = useState<'all' | 'free_or_unlocked'>('all');
  const [unlockedVideoIds, setUnlockedVideoIds] = useState<Set<string>>(new Set());
  const [resolvingVideoId, setResolvingVideoId] = useState<string | null>(null);
  const [resolvedCatalogMap, setResolvedCatalogMap] = useState<
    Record<string, MaterialExtractionResponse>
  >({});
  const [downloadStates, setDownloadStates] = useState<
    Record<
      string,
      {
        status: 'idle' | 'downloading' | 'done' | 'error';
        progressPct: number | null;
        errorMsg?: string;
      }
    >
  >({});

  useEffect(() => {
    if (!firebaseUser) {
      setUnlockedVideoIds(new Set());
      return;
    }
    let cancelled = false;
    void fetchMyServerEntitlements().then((items) => {
      if (cancelled) return;
      setUnlockedVideoIds(
        new Set(items.filter((e) => e.status === 'active').map((e) => e.videoId))
      );
    });
    return () => {
      cancelled = true;
    };
  }, [firebaseUser?.uid]);

  useEffect(() => {
    if (!preselectedVideoId) return;
    setActiveTab('registered');
    if (!resolvedCatalogMap[preselectedVideoId] && resolvingVideoId !== preselectedVideoId) {
      void handleResolveRegistered(preselectedVideoId);
    }
  }, [preselectedVideoId]);

  const handleExtractSubmit = async (e?: React.FormEvent, overrideUrl?: string) => {
    e?.preventDefault();
    const targetUrl = (overrideUrl ?? linkInput).trim();
    if (!targetUrl) {
      setLinkError(
        locale === 'id'
          ? 'Tempel tautan video terlebih dahulu (misalnya dari Facebook, Instagram, X, TikTok, atau MP4).'
          : 'Paste a video URL first (for example from Facebook, Instagram, X, TikTok, or MP4).'
      );
      return;
    }

    setExtractingLink(true);
    setLinkError(null);
    try {
      const outcome = await extractMaterialFromLink(targetUrl);
      setLinkResult(outcome);
      if (outcome.ok && outcome.variants.length > 0) {
        const nextEntry: RecentMaterialLinkItem = {
          url: targetUrl,
          title: outcome.title || outcome.platformLabel,
          platformLabel: outcome.platformLabel,
          savedAtIso: new Date().toISOString(),
        };
        setRecentLinks((prev) => {
          const filtered = prev.filter((p) => p.url !== targetUrl);
          const next = [nextEntry, ...filtered].slice(0, 5);
          saveRecentMaterialLinks(next);
          return next;
        });
      }
    } catch (err) {
      setLinkResult(null);
      setLinkError(
        err instanceof Error
          ? err.message
          : locale === 'id'
          ? 'Gagal memproses tautan video.'
          : 'Failed to process video URL.'
      );
    } finally {
      setExtractingLink(false);
    }
  };

  const handlePasteClipboard = async () => {
    try {
      if (navigator.clipboard?.readText) {
        const text = (await navigator.clipboard.readText()).trim();
        if (text) {
          setLinkInput(text);
          setLinkError(null);
        }
      }
    } catch {
      // Clipboard permission declined; user can paste normally via Ctrl+V / long press
    }
  };

  const handleResolveRegistered = async (videoId: string) => {
    setResolvingVideoId(videoId);
    try {
      const res = await resolveRegisteredVideoMaterial(videoId);
      setResolvedCatalogMap((prev) => ({
        ...prev,
        [videoId]: res,
      }));
    } catch (err) {
      setResolvedCatalogMap((prev) => ({
        ...prev,
        [videoId]: {
          ok: false,
          provider: 'unknown',
          platformLabel: 'DELOKEN',
          title: videoId,
          canonicalUrl: '',
          variants: [],
          messageId:
            err instanceof Error
              ? err.message
              : 'Gagal memuat file unduhan untuk tayangan ini.',
          messageEn:
            err instanceof Error
              ? err.message
              : 'Failed to load downloadable file for this release.',
        },
      }));
    } finally {
      setResolvingVideoId((curr) => (curr === videoId ? null : curr));
    }
  };

  const triggerBrowserSave = (href: string, filename: string, newTab = false) => {
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    if (newTab) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const fetchChunkWithRetry = async (
    url: string,
    rangeHeader: string,
    retries = 2
  ): Promise<Response> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await fetch(url, { headers: { Range: rangeHeader } });
        if (res.status >= 500 && attempt < retries) {
          await new Promise((r) => window.setTimeout(r, 450 * (attempt + 1)));
          continue;
        }
        return res;
      } catch (err) {
        lastError = err;
        if (attempt < retries) {
          await new Promise((r) => window.setTimeout(r, 450 * (attempt + 1)));
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(
          locale === 'id'
            ? 'Koneksi terputus saat mengunduh video.'
            : 'Connection interrupted while downloading video.'
        );
  };

  const handleSaveVariantToDevice = async (
    variant: MaterialDownloadVariant,
    variantKey: string
  ) => {
    setDownloadStates((prev) => ({
      ...prev,
      [variantKey]: { status: 'downloading', progressPct: 0 },
    }));

    const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB per chunk (fast inside Vercel timeout & well below 4.5MB limit)
    const MAX_BROWSER_BLOB_BYTES = 80 * 1024 * 1024;

    try {
      const firstRes = await fetchChunkWithRetry(
        variant.downloadUrl,
        `bytes=0-${CHUNK_SIZE - 1}`,
        2
      );

      const firstType = (firstRes.headers.get('content-type') || '').toLowerCase();
      if (!firstRes.ok || firstType.includes('application/json') || firstType.startsWith('text/html')) {
        const errPayload = (await firstRes.json().catch(() => null)) as {
          error?: string;
          code?: string;
        } | null;

        if (
          errPayload?.code === 'UPSTREAM_NO_RANGE_TOO_LARGE' &&
          isSafeHttpsHref(variant.directUrl)
        ) {
          triggerBrowserSave(variant.directUrl, variant.filename, true);
          setDownloadStates((prev) => ({
            ...prev,
            [variantKey]: { status: 'done', progressPct: 100 },
          }));
          window.setTimeout(() => {
            setDownloadStates((prev) => {
              const next = { ...prev };
              if (next[variantKey]?.status === 'done') delete next[variantKey];
              return next;
            });
          }, 4000);
          return;
        }

        throw new Error(
          errPayload?.error ||
            (locale === 'id'
              ? `Server mengembalikan status ${firstRes.status} saat mengunduh.`
              : `Download failed with status ${firstRes.status}.`)
        );
      }

      const contentType =
        firstType.split(';')[0].trim() || variant.mimeType || 'video/mp4';
      const chunks: BlobPart[] = [];

      if (firstRes.status === 206) {
        const contentRange = firstRes.headers.get('content-range') || '';
        const rangeMatch = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(contentRange);
        const firstBuf = await firstRes.arrayBuffer();
        chunks.push(firstBuf);

        const totalBytes =
          rangeMatch && rangeMatch[3] !== '*' ? Number(rangeMatch[3]) : null;

        if (totalBytes && totalBytes > MAX_BROWSER_BLOB_BYTES) {
          if (isSafeHttpsHref(variant.directUrl)) {
            triggerBrowserSave(variant.directUrl, variant.filename, true);
            setDownloadStates((prev) => ({
              ...prev,
              [variantKey]: { status: 'done', progressPct: 100 },
            }));
            return;
          }
          triggerBrowserSave(variant.downloadUrl, variant.filename, false);
          setDownloadStates((prev) => ({
            ...prev,
            [variantKey]: { status: 'done', progressPct: 100 },
          }));
          return;
        }

        let offset = firstBuf.byteLength;
        if (totalBytes && totalBytes > 0) {
          setDownloadStates((prev) => ({
            ...prev,
            [variantKey]: {
              status: 'downloading',
              progressPct: Math.min(99, Math.round((offset / totalBytes) * 100)),
            },
          }));
        }

        while (totalBytes ? offset < totalBytes : firstBuf.byteLength === CHUNK_SIZE) {
          const end = totalBytes
            ? Math.min(totalBytes - 1, offset + CHUNK_SIZE - 1)
            : offset + CHUNK_SIZE - 1;
          const nextRes = await fetchChunkWithRetry(
            variant.downloadUrl,
            `bytes=${offset}-${end}`,
            2
          );
          if (!nextRes.ok) {
            throw new Error(
              locale === 'id'
                ? 'Koneksi terputus saat mengunduh bagian video HD.'
                : 'Connection interrupted while downloading HD video chunk.'
            );
          }
          const nextBuf = await nextRes.arrayBuffer();
          if (nextBuf.byteLength === 0) break;
          chunks.push(nextBuf);
          offset += nextBuf.byteLength;

          if (totalBytes && totalBytes > 0) {
            setDownloadStates((prev) => ({
              ...prev,
              [variantKey]: {
                status: 'downloading',
                progressPct: Math.min(99, Math.round((offset / totalBytes) * 100)),
              },
            }));
          }
          if (nextBuf.byteLength < CHUNK_SIZE && (!totalBytes || offset >= totalBytes)) {
            break;
          }
        }
      } else {
        const fullBuf = await firstRes.arrayBuffer();
        chunks.push(fullBuf);
      }

      const blob = new Blob(chunks, { type: contentType });
      const objectUrl = URL.createObjectURL(blob);
      triggerBrowserSave(objectUrl, variant.filename, false);
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);

      setDownloadStates((prev) => ({
        ...prev,
        [variantKey]: { status: 'done', progressPct: 100 },
      }));
      window.setTimeout(() => {
        setDownloadStates((prev) => {
          const next = { ...prev };
          if (next[variantKey]?.status === 'done') {
            delete next[variantKey];
          }
          return next;
        });
      }, 4000);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : locale === 'id'
          ? 'Gagal menyimpan file ke perangkat.'
          : 'Failed to save file to device.';
      setDownloadStates((prev) => ({
        ...prev,
        [variantKey]: { status: 'error', progressPct: null, errorMsg: msg },
      }));
    }
  };

  const filteredCatalog = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    const list = catalog.filter((item) => {
      if (accessFilter === 'free_or_unlocked') {
        const downloadable = isFreeContent(item) || unlockedVideoIds.has(item.id);
        if (!downloadable) return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.creatorName.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q)
      );
    });

    if (preselectedVideoId) {
      return [...list].sort((a, b) =>
        a.id === preselectedVideoId ? -1 : b.id === preselectedVideoId ? 1 : 0
      );
    }
    return list;
  }, [catalog, catalogSearch, accessFilter, unlockedVideoIds, preselectedVideoId]);

  const renderVariantList = (
    variants: MaterialDownloadVariant[],
    keyPrefix: string
  ) => (
    <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden">
      {variants.map((variant) => {
        const itemKey = `${keyPrefix}-${variant.id}`;
        const sizeLabel = formatFileSize(variant.sizeBytes);
        const dlState = downloadStates[itemKey];
        const isDownloading = dlState?.status === 'downloading';
        const isDone = dlState?.status === 'done';
        const isError = dlState?.status === 'error';
        return (
          <div key={variant.id} className="px-4 py-3 space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900 dark:text-white">
                    {variant.label}
                  </span>
                  {variant.recommended && (
                    <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                      {locale === 'id' ? 'Disarankan' : 'Recommended'}
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {variant.quality} · {variant.format.toUpperCase()}
                  {sizeLabel ? ` · ${sizeLabel}` : ''}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={isDownloading}
                  isLoading={isDownloading}
                  leftIcon={
                    isDone ? (
                      <CheckCircle2 className="w-4 h-4" />
                    ) : (
                      <Download className="w-4 h-4" />
                    )
                  }
                  onClick={() => void handleSaveVariantToDevice(variant, itemKey)}
                >
                  {isDownloading
                    ? dlState?.progressPct && dlState.progressPct > 0
                      ? `${locale === 'id' ? 'Menyimpan' : 'Saving'} ${dlState.progressPct}%`
                      : locale === 'id'
                      ? 'Mengunduh...'
                      : 'Downloading...'
                    : isDone
                    ? locale === 'id'
                      ? 'Tersimpan di Perangkat'
                      : 'Saved to Device'
                    : locale === 'id'
                    ? 'Simpan ke Perangkat'
                    : 'Save to Device'}
                </Button>

                {isSafeHttpsHref(variant.directUrl) && (
                  <a
                    href={variant.directUrl}
                    download={variant.filename}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{locale === 'id' ? 'Tautan Langsung' : 'Direct Link'}</span>
                  </a>
                )}
              </div>
            </div>

            {isError && dlState?.errorMsg && (
              <div
                role="alert"
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-xs text-rose-800 dark:text-rose-200"
              >
                <span className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{dlState.errorMsg}</span>
                </span>
                {isSafeHttpsHref(variant.directUrl) && (
                  <a
                    href={variant.directUrl}
                    download={variant.filename}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-semibold underline shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>
                      {locale === 'id' ? 'Coba Unduh Langsung' : 'Try Direct Download'}
                    </span>
                  </a>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="max-w-6xl mx-auto px-3.5 sm:px-6 lg:px-8 py-6 sm:py-10 space-y-6 sm:space-y-8">
      {/* Header Section */}
      <header className="space-y-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
          <FolderDown className="w-4 h-4" aria-hidden="true" />
          <span>{locale === 'id' ? 'Pustaka Bahan Konten' : 'Content Assets Studio'}</span>
        </div>
        <h1 className="font-display text-2xl sm:text-4xl font-bold tracking-tight text-slate-900 dark:text-white">
          {locale === 'id'
            ? 'Unduh Bahan Konten Video ke Perangkat'
            : 'Save Video Materials to Your Device'}
        </h1>
        <p className="text-sm sm:text-base text-slate-600 dark:text-slate-300 max-w-3xl leading-relaxed">
          {locale === 'id'
            ? 'Simpan file video dari tayangan yang terdaftar di DELOKEN atau ekstrak langsung dari tautan Facebook, Instagram, X, TikTok, Vimeo, Streamable, Google Drive, maupun tautan MP4 publik.'
            : 'Download video assets from DELOKEN releases or extract downloadable MP4 files from Facebook, Instagram, X, TikTok, Vimeo, Streamable, Google Drive, and direct video links.'}
        </p>

        {/* Workspace Switcher */}
        <div
          role="tablist"
          aria-label={locale === 'id' ? 'Mode bahan konten' : 'Content material mode'}
          className="inline-flex w-full sm:w-auto p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 gap-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'link'}
            onClick={() => setActiveTab('link')}
            className={`flex-1 sm:flex-initial min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-colors cursor-pointer ${
              activeTab === 'link'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Link2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{locale === 'id' ? 'Ekstrak dari Link' : 'Extract from Link'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'registered'}
            onClick={() => setActiveTab('registered')}
            className={`flex-1 sm:flex-initial min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-colors cursor-pointer ${
              activeTab === 'registered'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Film className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>
              {locale === 'id'
                ? `Video Terdaftar (${catalog.length})`
                : `Registered Videos (${catalog.length})`}
            </span>
          </button>
        </div>
      </header>

      {/* TAB 1: External Link Extractor */}
      {activeTab === 'link' && (
        <section className="space-y-6">
          <form
            onSubmit={(e) => void handleExtractSubmit(e)}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-4 shadow-xs"
          >
            <div className="space-y-1">
              <label
                htmlFor="material-url-input"
                className="block text-sm font-semibold text-slate-900 dark:text-white"
              >
                {locale === 'id' ? 'Tempel Tautan Video Publik' : 'Paste Public Video URL'}
              </label>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Facebook · Instagram · X (Twitter) · TikTok · Streamable · Vimeo · Google Drive · Archive.org · Direct MP4 / WebM
              </p>
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <div className="flex-1 flex items-center gap-1 min-h-[46px] pl-3.5 pr-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 focus-within:ring-2 focus-within:ring-emerald-600 focus-within:border-emerald-600">
                <input
                  id="material-url-input"
                  type="url"
                  inputMode="url"
                  value={linkInput}
                  onChange={(e) => setLinkInput(e.target.value)}
                  placeholder="https://www.facebook.com/watch/?v=... atau https://x.com/.../status/..."
                  className="flex-1 min-w-0 bg-transparent py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none"
                />
                <div className="flex items-center gap-1 shrink-0">
                  {linkInput && (
                    <button
                      type="button"
                      onClick={() => {
                        setLinkInput('');
                        setLinkError(null);
                      }}
                      aria-label={locale === 'id' ? 'Hapus tautan' : 'Clear URL'}
                      className="min-w-[34px] min-h-[34px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handlePasteClipboard()}
                    aria-label={locale === 'id' ? 'Tempel dari clipboard' : 'Paste from clipboard'}
                    className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-200/70 dark:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                  >
                    <ClipboardPaste className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{locale === 'id' ? 'Tempel' : 'Paste'}</span>
                  </button>
                </div>
              </div>

              <Button
                type="submit"
                variant="primary"
                size="lg"
                isLoading={extractingLink}
                leftIcon={<Download className="w-4 h-4" />}
                className="sm:w-auto shrink-0"
              >
                {locale === 'id' ? 'Ambil Video' : 'Extract Video'}
              </Button>
            </div>

            {linkError && (
              <div
                role="alert"
                className="flex items-start gap-2.5 p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-xs sm:text-sm text-rose-800 dark:text-rose-200"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{linkError}</span>
              </div>
            )}
          </form>

          {/* Extraction Result */}
          {extractingLink && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 flex items-center gap-3 text-sm text-slate-600 dark:text-slate-300">
              <Loader2 className="w-5 h-5 animate-spin text-emerald-600 shrink-0" />
              <span>
                {locale === 'id'
                  ? 'Mengambil aliran MP4/WebM publik dari tautan sumber...'
                  : 'Extracting public MP4/WebM video streams from source link...'}
              </span>
            </div>
          )}

          {!extractingLink && linkResult && (
            <article className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-5 shadow-xs">
              <div className="flex flex-col md:flex-row gap-4 sm:gap-5">
                {linkResult.thumbnailUrl && (
                  <div className="w-full md:w-64 aspect-video rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 shrink-0">
                    <MediaImage
                      src={linkResult.thumbnailUrl}
                      alt={linkResult.title}
                      fallbackTitle={linkResult.title}
                      className="w-full h-full"
                    />
                  </div>
                )}

                <div className="flex-1 min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                      {linkResult.platformLabel}
                    </span>
                    {linkResult.author && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{linkResult.author}</span>
                      </>
                    )}
                    {formatClipDuration(linkResult.durationSeconds) && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatClipDuration(linkResult.durationSeconds)}
                        </span>
                      </>
                    )}
                  </div>

                  <h2 className="font-display text-lg sm:text-xl font-bold text-slate-900 dark:text-white break-words">
                    {linkResult.title}
                  </h2>

                  <p
                    className={`text-xs sm:text-sm ${
                      linkResult.ok
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {locale === 'id' ? linkResult.messageId : linkResult.messageEn}
                  </p>
                </div>
              </div>

              {linkResult.ok && linkResult.variants.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                    <span>
                      {locale === 'id'
                        ? 'Pilih kualitas lalu simpan langsung ke perangkat Anda'
                        : 'Choose a quality option to save directly to your device'}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleExtractSubmit(undefined, linkInput)}
                      className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-semibold hover:underline cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{locale === 'id' ? 'Muat Ulang' : 'Refresh'}</span>
                    </button>
                  </div>
                  {renderVariantList(linkResult.variants, 'ext')}
                </div>
              )}
            </article>
          )}

          {/* Recent Extractions */}
          {recentLinks.length > 0 && (
            <section className="space-y-3 pt-2">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  {locale === 'id' ? 'Tautan Terakhir Diproses' : 'Recently Processed Links'}
                </h2>
                <button
                  type="button"
                  onClick={() => {
                    setRecentLinks([]);
                    saveRecentMaterialLinks([]);
                  }}
                  className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{locale === 'id' ? 'Bersihkan' : 'Clear'}</span>
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {recentLinks.map((entry) => (
                  <button
                    key={entry.url}
                    type="button"
                    onClick={() => {
                      setLinkInput(entry.url);
                      void handleExtractSubmit(undefined, entry.url);
                    }}
                    className="text-left p-3.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-emerald-500/60 transition-colors cursor-pointer space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-emerald-700 dark:text-emerald-400 font-semibold">
                      <span>{entry.platformLabel}</span>
                      <span className="text-slate-400 font-normal">
                        {locale === 'id' ? 'Ekstrak ulang' : 'Extract again'}
                      </span>
                    </div>
                    <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                      {entry.title}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 truncate font-mono">
                      {entry.url}
                    </p>
                  </button>
                ))}
              </div>
            </section>
          )}
        </section>
      )}

      {/* TAB 2: Registered DELOKEN Videos */}
      {activeTab === 'registered' && (
        <section className="space-y-5">
          {/* Search & Filter Controls */}
          <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
            <div className="relative flex-1 max-w-md">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              />
              <input
                type="search"
                value={catalogSearch}
                onChange={(e) => setCatalogSearch(e.target.value)}
                placeholder={
                  locale === 'id'
                    ? 'Cari judul video atau nama kreator...'
                    : 'Search release title or creator...'
                }
                className="w-full min-h-[44px] pl-10 pr-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setAccessFilter('all')}
                className={`min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                  accessFilter === 'all'
                    ? 'bg-emerald-600 text-white border-emerald-600'
                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300'
                }`}
              >
                {locale === 'id' ? 'Semua Tayangan' : 'All Releases'}
              </button>
              <button
                type="button"
                onClick={() => setAccessFilter('free_or_unlocked')}
                className={`min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                  accessFilter === 'free_or_unlocked'
                    ? 'bg-emerald-600 text-white border-emerald-600'
                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300'
                }`}
              >
                {locale === 'id' ? 'Gratis & Terbuka' : 'Free & Unlocked'}
              </button>
            </div>
          </div>

          {filteredCatalog.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center space-y-2">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                {locale === 'id'
                  ? 'Tidak ada video terdaftar yang cocok'
                  : 'No matching registered videos'}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {locale === 'id'
                  ? 'Ubah kata kunci pencarian atau filter akses.'
                  : 'Adjust your search query or access filter.'}
              </p>
            </div>
          ) : (
            <div className="space-y-3.5">
              {filteredCatalog.map((item) => {
                const isFree = isFreeContent(item);
                const isUnlocked = isFree || unlockedVideoIds.has(item.id);
                const categoryLabel =
                  locale === 'id' ? CATEGORY_LABELS_ID[item.category] : item.category;
                const priceLabel = formatReleasePrice(item, locale, currency);
                const resolved = resolvedCatalogMap[item.id];
                const isResolving = resolvingVideoId === item.id;
                const isFocused = preselectedVideoId === item.id;

                return (
                  <article
                    key={item.id}
                    className={`bg-white dark:bg-slate-900 border rounded-2xl p-4 sm:p-5 space-y-4 shadow-xs transition-colors ${
                      isFocused
                        ? 'border-emerald-500 dark:border-emerald-600'
                        : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="flex items-start gap-3.5 sm:gap-4 min-w-0">
                        <button
                          type="button"
                          onClick={() => onSelectContent(item)}
                          className="w-28 sm:w-36 aspect-video rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 shrink-0 cursor-pointer"
                        >
                          <MediaImage
                            src={item.thumbnailUrl}
                            alt={item.title}
                            fallbackTitle={item.title}
                            className="w-full h-full"
                          />
                        </button>

                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                            <span
                              className={`font-semibold ${
                                isUnlocked
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-slate-700 dark:text-slate-300'
                              }`}
                            >
                              {isFree
                                ? locale === 'id'
                                  ? 'Gratis'
                                  : 'Free'
                                : unlockedVideoIds.has(item.id)
                                ? locale === 'id'
                                  ? 'Akses Aktif'
                                  : 'Unlocked'
                                : priceLabel}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{categoryLabel}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {formatDuration(item.durationMinutes, locale)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">{item.resolution}</span>
                          </div>

                          <button
                            type="button"
                            onClick={() => onSelectContent(item)}
                            className="text-left font-display text-base sm:text-lg font-bold text-slate-900 dark:text-white hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors cursor-pointer line-clamp-2"
                          >
                            {item.title}
                          </button>

                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            {item.creatorName}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          variant={isUnlocked ? 'primary' : 'outline'}
                          size="sm"
                          isLoading={isResolving}
                          leftIcon={
                            isUnlocked ? (
                              <FolderDown className="w-4 h-4" />
                            ) : (
                              <Lock className="w-4 h-4" />
                            )
                          }
                          onClick={() => void handleResolveRegistered(item.id)}
                        >
                          {resolved
                            ? locale === 'id'
                              ? 'Periksa Ulang'
                              : 'Refresh File'
                            : locale === 'id'
                            ? 'Siapkan Unduhan'
                            : 'Prepare Download'}
                        </Button>
                      </div>
                    </div>

                    {resolved && (
                      <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
                        {resolved.ok && resolved.variants.length > 0 ? (
                          renderVariantList(resolved.variants, item.id)
                        ) : resolved.requiresUnlock ? (
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                            <div className="flex items-start gap-2.5 text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                              <Lock className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                              <span>
                                {locale === 'id'
                                  ? resolved.messageId
                                  : resolved.messageEn}
                              </span>
                            </div>
                            <Button
                              variant="primary"
                              size="sm"
                              onClick={() => onRequestUnlock(item)}
                              className="shrink-0"
                            >
                              {locale === 'id'
                                ? `Buka Akses · ${priceLabel}`
                                : `Unlock · ${priceLabel}`}
                            </Button>
                          </div>
                        ) : (
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 text-xs sm:text-sm text-amber-800 dark:text-amber-200">
                            <div className="flex items-start gap-2.5">
                              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                              <span>
                                {locale === 'id'
                                  ? resolved.messageId
                                  : resolved.messageEn}
                              </span>
                            </div>
                            {resolved.processing && (
                              <Button
                                variant="outline"
                                size="sm"
                                leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                                onClick={() => void handleResolveRegistered(item.id)}
                                className="shrink-0"
                              >
                                {locale === 'id' ? 'Cek Status MP4' : 'Check MP4 Status'}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
