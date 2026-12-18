import { auth } from '../lib/firebase';
import type {
  ContentCategory,
  DirectStreamFormat,
  EntitlementRecord,
  VideoAssetProvider,
} from '../types/vyora';
import type { LinkInspectionDiagnostics } from './videoImport/types';

export interface StreamAuthorizationResponse {
  mode: 'preview' | 'full';
  isFree?: boolean;
  streamType?:
    | 'hls'
    | 'file'
    | 'youtube'
    | 'facebook'
    | 'vimeo'
    | 'dailymotion'
    | 'streamable'
    | 'tiktok'
    | 'x'
    | 'instagram'
    | 'google_drive'
    | 'archive_org'
    | 'twitch'
    | 'rumble'
    | 'odysee'
    | 'loom'
    | 'bilibili'
    | 'html_embed'
    | 'direct_video';
  provider?: VideoAssetProvider;
  youtubeVideoId?: string;
  youtubePlaylistId?: string;
  facebookVideoUrl?: string;
  xPostUrl?: string;
  vimeoVideoId?: string;
  vimeoHash?: string;
  dailymotionVideoId?: string;
  streamableId?: string;
  twitchRef?: string;
  directFormat?: DirectStreamFormat;
  signedHls?: boolean;
  videoId: string;
  previewLimitSeconds: number;
  resumeSeconds: number;
  manifestUrl: string;
  entitlement: {
    status: 'active';
    expiresAt: string;
    remainingDays: number;
  } | null;
  serverTimeIso: string;
}

export interface StreamCapabilities {
  cloudflareStreamConfigured: boolean;
  cloudflareSigningConfigured: boolean;
}

export interface CloudflareVideoStatus {
  uid: string;
  readyToStream: boolean;
  state: string;
  pctComplete: number;
  durationSeconds: number;
  thumbnailUrl?: string;
}

export interface UploadedVideoMediaResult {
  kind: 'video';
  provider: 'private_storage' | 'cloudflare_stream';
  assetRef: string;
  mimeType: string;
  sizeBytes: number;
  contentSha256?: string;
}

export interface UploadedThumbnailMediaResult {
  kind: 'thumbnail';
  thumbnailUrl: string;
  mimeType: string;
  sizeBytes: number;
}

export interface ServerEntitlementItem extends EntitlementRecord {
  remainingDays: number;
}

export interface DuplicateCheckResponse {
  duplicate: boolean;
  matchedBy?: 'source' | 'file_hash';
  existingVideoId?: string;
  sourceKey?: string | null;
  messageId?: string;
  messageEn?: string;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

class StreamingSha256 {
  private h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private w = new Uint32Array(64);

  private compress(data: Uint8Array, offset: number) {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4;
      w[i] =
        ((data[idx] << 24) |
          (data[idx + 1] << 16) |
          (data[idx + 2] << 8) |
          data[idx + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h[0];
    let b = this.h[1];
    let c = this.h[2];
    let d = this.h[3];
    let e = this.h[4];
    let f = this.h[5];
    let g = this.h[6];
    let h = this.h[7];

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + h) >>> 0;
  }

  update(chunk: Uint8Array) {
    this.totalBytes += chunk.length;
    let pos = 0;
    if (this.blockLen > 0) {
      const needed = 64 - this.blockLen;
      const take = Math.min(needed, chunk.length);
      this.block.set(chunk.subarray(0, take), this.blockLen);
      this.blockLen += take;
      pos += take;
      if (this.blockLen === 64) {
        this.compress(this.block, 0);
        this.blockLen = 0;
      }
    }
    while (pos + 64 <= chunk.length) {
      this.compress(chunk, pos);
      pos += 64;
    }
    if (pos < chunk.length) {
      const rem = chunk.subarray(pos);
      this.block.set(rem, 0);
      this.blockLen = rem.length;
    }
  }

  digestHex(): string {
    const bitLen = this.totalBytes * 8;
    const padBuf = new Uint8Array(this.blockLen < 56 ? 64 : 128);
    padBuf.set(this.block.subarray(0, this.blockLen), 0);
    padBuf[this.blockLen] = 0x80;

    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen >>> 0;
    const view = new DataView(padBuf.buffer);
    view.setUint32(padBuf.length - 8, hi, false);
    view.setUint32(padBuf.length - 4, lo, false);

    for (let off = 0; off < padBuf.length; off += 64) {
      this.compress(padBuf, off);
    }

    return Array.from(this.h)
      .map((val) => val.toString(16).padStart(8, '0'))
      .join('');
  }
}

export async function computeFileSha256(file: File): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle && file.size <= 120 * 1024 * 1024) {
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  const hasher = new StreamingSha256();
  const chunkBytes = 8 * 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    const slice = file.slice(offset, Math.min(file.size, offset + chunkBytes));
    const buf = await slice.arrayBuffer();
    hasher.update(new Uint8Array(buf));
  }
  return hasher.digestHex();
}

export async function checkCreatorMediaDuplicate(input: {
  provider?: VideoAssetProvider;
  assetRef?: string;
  contentSha256?: string;
  excludeVideoId?: string;
}): Promise<DuplicateCheckResponse> {
  if (!auth.currentUser) {
    return { duplicate: false };
  }
  const headers = await getBearerHeaders();
  const res = await fetch('/api/creator/check-media-duplicate', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || 'Gagal memeriksa duplikasi media di server.');
  }
  return (await res.json()) as DuplicateCheckResponse;
}

async function getBearerHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const currentUser = auth.currentUser;
  if (currentUser) {
    const idToken = await currentUser.getIdToken();
    headers.Authorization = `Bearer ${idToken}`;
  }
  return headers;
}

function inferUploadMimeType(file: File): string {
  if (file.type && file.type.trim().length > 0) {
    return file.type;
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.ogv')) return 'video/ogg';
  if (lower.endsWith('.3gp')) return 'video/3gpp';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

export async function fetchStreamCapabilities(): Promise<StreamCapabilities> {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) {
      return {
        cloudflareStreamConfigured: false,
        cloudflareSigningConfigured: false,
      };
    }
    const data = (await res.json()) as {
      media?: {
        cloudflareStreamConfigured?: boolean;
        cloudflareSigningConfigured?: boolean;
      };
    };
    return {
      cloudflareStreamConfigured: Boolean(data.media?.cloudflareStreamConfigured),
      cloudflareSigningConfigured: Boolean(data.media?.cloudflareSigningConfigured),
    };
  } catch {
    return {
      cloudflareStreamConfigured: false,
      cloudflareSigningConfigured: false,
    };
  }
}

export async function uploadVideoToCloudflareStream(
  file: File,
  onProgress?: (percent: number) => void,
  contentSha256?: string
): Promise<UploadedVideoMediaResult> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Authentication required before uploading media.');
  }
  const resolvedSha = contentSha256 || (await computeFileSha256(file));
  const headers = await getBearerHeaders();
  const initRes = await fetch('/api/creator/cloudflare-direct-upload', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      uploadLength: file.size,
      filename: file.name,
      maxDurationSeconds: 21600,
      contentSha256: resolvedSha,
    }),
  });

  if (!initRes.ok) {
    const body = (await initRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(
      body.error || 'Failed to initialize Cloudflare Stream direct upload.'
    );
  }

  const session = (await initRes.json()) as {
    uid: string;
    uploadUrl: string;
    contentSha256?: string;
  };

  // Upload directly from browser to Cloudflare Stream edge using TUS 10MB chunks
  // so zero video bytes consume server RAM or disk even for >100MB films.
  const chunkSize = 10 * 1024 * 1024;
  let offset = 0;
  onProgress?.(0);

  while (offset < file.size) {
    const end = Math.min(file.size, offset + chunkSize);
    const slice = file.slice(offset, end);

    let uploadedChunk = false;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const patchRes = await fetch(session.uploadUrl, {
          method: 'PATCH',
          headers: {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(offset),
            'Content-Type': 'application/offset+octet-stream',
          },
          body: slice,
        });

        if (!patchRes.ok) {
          throw new Error(`Cloudflare TUS chunk upload failed (${patchRes.status}).`);
        }

        const nextOffsetHeader = patchRes.headers.get('upload-offset');
        offset = nextOffsetHeader ? Number(nextOffsetHeader) : end;
        uploadedChunk = true;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error('Chunk upload error');
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
    }

    if (!uploadedChunk) {
      throw lastError || new Error('Failed while uploading video chunks to Cloudflare Stream.');
    }

    const pct = Math.min(100, Math.round((offset / file.size) * 100));
    onProgress?.(pct);
  }

  return {
    kind: 'video',
    provider: 'cloudflare_stream',
    assetRef: session.uid,
    mimeType: inferUploadMimeType(file),
    sizeBytes: file.size,
    contentSha256: session.contentSha256 || resolvedSha,
  };
}

export async function fetchCloudflareVideoStatus(
  uid: string
): Promise<CloudflareVideoStatus | null> {
  if (!auth.currentUser) return null;
  const headers = await getBearerHeaders();
  const res = await fetch(
    `/api/creator/cloudflare-status/${encodeURIComponent(uid)}`,
    { headers }
  );
  if (!res.ok) return null;
  return (await res.json()) as CloudflareVideoStatus;
}

async function readUploadErrorMessage(res: Response, fallback: string): Promise<string> {
  const rawText = await res.text().catch(() => '');
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as { error?: string };
      if (parsed.error) return parsed.error;
    } catch {
      // Non-JSON proxy error (e.g. HTTP 413/502 HTML)
    }
  }
  if (res.status === 413) {
    return 'Ukuran permintaan unggahan melebihi batas server (HTTP 413).';
  }
  return `${fallback} (HTTP ${res.status})`;
}

export async function uploadCreatorMedia(
  file: File,
  onProgress?: (percent: number) => void,
  contentSha256?: string
): Promise<UploadedVideoMediaResult | UploadedThumbnailMediaResult> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Authentication required before uploading media.');
  }
  const idToken = await currentUser.getIdToken();
  const safeAsciiName = file.name.replace(/[^\x20-\x7E]/g, '-').slice(0, 160) || 'video.mp4';
  const safeHeaderSlug = safeAsciiName
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .slice(0, 48);
  const contentType = inferUploadMimeType(file);
  const resolvedSha =
    !contentType.startsWith('image/')
      ? contentSha256 || (await computeFileSha256(file))
      : undefined;

  // Use 8MB chunked upload for local video files > 8MB so requests stay safely under Cloud Run 32MB limit
  const LOCAL_CHUNK_BYTES = 8 * 1024 * 1024;
  if (file.size > LOCAL_CHUNK_BYTES && !contentType.startsWith('image/')) {
    const totalChunks = Math.ceil(file.size / LOCAL_CHUNK_BYTES);
    onProgress?.(0);

    const initRes = await fetch('/api/creator/upload-media/init', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filename: safeAsciiName,
        mimeType: contentType,
        totalBytes: file.size,
        totalChunks,
        contentSha256: resolvedSha,
      }),
    });
    if (!initRes.ok) {
      throw new Error(await readUploadErrorMessage(initRes, 'Failed to initialize video upload'));
    }
    const { uploadId } = (await initRes.json()) as { uploadId: string };

    for (let idx = 0; idx < totalChunks; idx += 1) {
      const start = idx * LOCAL_CHUNK_BYTES;
      const end = Math.min(file.size, start + LOCAL_CHUNK_BYTES);
      const slice = file.slice(start, end);

      let uploaded = false;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const chunkRes = await fetch('/api/creator/upload-media/chunk', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${idToken}`,
              'Content-Type': 'application/octet-stream',
              'x-upload-id': uploadId,
              'x-chunk-index': String(idx),
            },
            body: slice,
          });
          if (!chunkRes.ok) {
            throw new Error(
              await readUploadErrorMessage(chunkRes, `Chunk #${idx + 1} upload failed`)
            );
          }
          uploaded = true;
          break;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error('Chunk upload error');
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
          }
        }
      }
      if (!uploaded) {
        throw lastErr || new Error('Failed to upload video chunk.');
      }
      onProgress?.(Math.min(96, Math.round((end / file.size) * 96)));
    }

    const completeRes = await fetch('/api/creator/upload-media/complete', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ uploadId }),
    });
    if (!completeRes.ok) {
      throw new Error(await readUploadErrorMessage(completeRes, 'Failed to finalize video upload'));
    }
    onProgress?.(100);
    return (await completeRes.json()) as UploadedVideoMediaResult;
  }

  const res = await fetch('/api/creator/upload-media', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': contentType,
      'x-deloken-filename': safeHeaderSlug || 'deloken-media',
      'x-deloken-original-filename': safeAsciiName,
    },
    body: file,
  });

  if (!res.ok) {
    throw new Error(await readUploadErrorMessage(res, 'Media upload failed'));
  }

  return (await res.json()) as
    | UploadedVideoMediaResult
    | UploadedThumbnailMediaResult;
}

export async function inspectCreatorVideoLink(
  url: string
): Promise<LinkInspectionDiagnostics> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Authentication required before checking a video link.');
  }
  const headers = await getBearerHeaders();
  const res = await fetch('/api/creator/inspect-video-link', {
    method: 'POST',
    headers,
    body: JSON.stringify({ url }),
  });
  const body = (await res.json().catch(() => ({}))) as LinkInspectionDiagnostics & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(body.error || 'Failed to inspect video link.');
  }
  return body;
}

export async function registerCreatorVideoMedia(input: {
  videoId: string;
  provider: VideoAssetProvider;
  assetRef: string;
  mimeType?: string;
  contentSha256?: string;
}): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const headers = await getBearerHeaders();
      const res = await fetch('/api/creator/register-video-media', {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
      });
      if (res.ok) return;
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      lastError = new Error(body.error || `Failed to register creator media mapping (${res.status}).`);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        break;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Network error registering media.');
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastError || new Error('Failed to register creator media mapping.');
}

export interface MediaSyncBatchItem {
  videoId: string;
  creatorId: string;
  provider: string;
  assetRef: string;
  mimeType?: string;
}

export async function syncCreatorVideoMediaBatch(
  items: MediaSyncBatchItem[]
): Promise<{ synced: number; skipped: number; failed: number }> {
  if (!auth.currentUser || items.length === 0) {
    return { synced: 0, skipped: 0, failed: 0 };
  }
  const headers = await getBearerHeaders();
  let synced = 0;
  let skipped = 0;
  let failed = 0;
  for (let i = 0; i < items.length; i += 150) {
    const chunk = items.slice(i, i + 150);
    const res = await fetch('/api/creator/sync-video-media-batch', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: chunk }),
    });
    if (res.ok) {
      const data = (await res.json()) as { synced?: number; skipped?: number; failed?: number };
      synced += data.synced ?? 0;
      skipped += data.skipped ?? 0;
      failed += data.failed ?? 0;
    } else {
      failed += chunk.length;
    }
  }
  return { synced, skipped, failed };
}

export async function adminSyncCreatorMediaBatch(
  items: MediaSyncBatchItem[]
): Promise<{ synced: number; skipped: number; failed: number }> {
  if (!auth.currentUser || items.length === 0) {
    return { synced: 0, skipped: 0, failed: 0 };
  }
  const headers = await getBearerHeaders();
  let synced = 0;
  let skipped = 0;
  let failed = 0;
  for (let i = 0; i < items.length; i += 200) {
    const chunk = items.slice(i, i + 200);
    const res = await fetch('/api/admin/sync-creator-media', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: chunk }),
    });
    if (res.ok) {
      const data = (await res.json()) as { synced?: number; skipped?: number; failed?: number };
      synced += data.synced ?? 0;
      skipped += data.skipped ?? 0;
      failed += data.failed ?? 0;
    } else {
      failed += chunk.length;
    }
  }
  return { synced, skipped, failed };
}

export async function authorizeVideoStream(
  videoId: string,
  category?: ContentCategory
): Promise<StreamAuthorizationResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/stream/authorize', {
    method: 'POST',
    headers,
    body: JSON.stringify({ videoId, category }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || 'Failed to authorize stream.');
  }
  return (await res.json()) as StreamAuthorizationResponse;
}

export async function savePlaybackProgress(
  videoId: string,
  positionSeconds: number
): Promise<void> {
  if (!auth.currentUser) return;
  const headers = await getBearerHeaders();
  await fetch('/api/playback/progress', {
    method: 'POST',
    headers,
    body: JSON.stringify({ videoId, positionSeconds }),
  });
}

export async function fetchMyServerEntitlements(): Promise<ServerEntitlementItem[]> {
  if (!auth.currentUser) return [];
  const headers = await getBearerHeaders();
  const res = await fetch('/api/entitlements/me', { headers });
  if (!res.ok) return [];
  const data = (await res.json()) as { entitlements?: ServerEntitlementItem[] };
  return data.entitlements ?? [];
}

export async function activatePhase3PreviewPass(input: {
  videoId: string;
  videoTitle: string;
  thumbnailUrl: string;
  resumeSeconds: number;
}): Promise<{ expiresAt: string; remainingDays: number; resumeSeconds: number }> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/entitlements/activate-phase3-pass', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || 'Unable to activate 30-day preview pass.');
  }
  const data = (await res.json()) as {
    entitlement: { expiresAt: string; remainingDays: number; resumeSeconds: number };
  };
  return data.entitlement;
}

export interface PublicMetricsSnapshot {
  videoViews: Record<string, number>;
  creatorFollowers: Record<string, number>;
}

export async function fetchPublicMetrics(): Promise<PublicMetricsSnapshot> {
  try {
    const res = await fetch('/api/videos/metrics');
    if (!res.ok) return { videoViews: {}, creatorFollowers: {} };
    const data = (await res.json()) as Partial<PublicMetricsSnapshot>;
    return {
      videoViews: data.videoViews ?? {},
      creatorFollowers: data.creatorFollowers ?? {},
    };
  } catch {
    return { videoViews: {}, creatorFollowers: {} };
  }
}

export async function recordVideoView(videoId: string): Promise<number | null> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(`/api/videos/${encodeURIComponent(videoId)}/view`, {
      method: 'POST',
      headers,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { viewCount?: number };
    return typeof data.viewCount === 'number' ? data.viewCount : null;
  } catch {
    return null;
  }
}

export async function syncCreatorFollowCount(
  creatorId: string,
  following: boolean
): Promise<number | null> {
  if (!auth.currentUser) return null;
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(
      `/api/creators/${encodeURIComponent(creatorId)}/follow-sync`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ following }),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { followerCount?: number };
    return typeof data.followerCount === 'number' ? data.followerCount : null;
  } catch {
    return null;
  }
}

export interface MaterialDownloadVariant {
  id: string;
  label: string;
  quality: string;
  format: 'mp4' | 'webm' | 'mov' | 'm4v' | 'mkv' | 'unknown';
  mimeType: string;
  sizeBytes?: number;
  recommended?: boolean;
  filename: string;
  downloadUrl: string;
  directUrl?: string;
}

export interface MaterialExtractionResponse {
  ok: boolean;
  requiresUnlock?: boolean;
  processing?: boolean;
  videoId?: string;
  provider: string;
  platformLabel: string;
  title: string;
  author?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  canonicalUrl: string;
  variants: MaterialDownloadVariant[];
  errorCode?: string;
  messageId: string;
  messageEn: string;
}

export async function extractMaterialFromLink(
  url: string
): Promise<MaterialExtractionResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/materials/extract-link', {
    method: 'POST',
    headers,
    body: JSON.stringify({ url }),
  });
  const body = (await res.json().catch(() => null)) as MaterialExtractionResponse | null;
  if (!body) {
    throw new Error('Gagal membaca respons server saat memproses tautan.');
  }
  return body;
}

export async function resolveRegisteredVideoMaterial(
  videoId: string
): Promise<MaterialExtractionResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/materials/resolve-registered', {
    method: 'POST',
    headers,
    body: JSON.stringify({ videoId }),
  });
  const body = (await res.json().catch(() => null)) as MaterialExtractionResponse | null;
  if (!body) {
    throw new Error('Gagal memuat sumber unduhan video terdaftar.');
  }
  return body;
}

