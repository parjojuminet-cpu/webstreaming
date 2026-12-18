import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import dotenv from 'dotenv';
import {
  ACCESS_WINDOW_MS,
  PAYMENT_TTL_MS,
  PREVIEW_LIMIT_SECONDS,
  SERVER_CREDIT_PACKAGES,
  buildQrisPayloadString,
  captureLivePayPalOrder,
  createLiveMidtransQris,
  createLivePayPalOrder,
  getPayPalAccessToken,
  getPayPalPaymentLink,
  getPublicMetricsSnapshot,
  isMidtransConfigured,
  isPayPalConfigured,
  loadLedger,
  recordVideoViewOnce,
  resolveServerVideoEntry,
  resolveServerVideoState,
  saveLedger,
  syncCreatorFollowServer,
  verifyMidtransWebhookSignature,
  withLedgerLock,
  type CreatorMediaBinding,
  type ServerEntitlement,
} from './paymentService.ts';
import { isSqlConfigured } from '../src/db/index.ts';
import {
  checkIdempotencySql,
  createVideoDeletionJobSql,
  deleteCreatorMediaByVideoIdSql,
  deleteThumbnailAssetSql,
  findDuplicateCreatorMediaSql,
  findPaymentForWebhookSql,
  fulfillPaymentAtomicSql,
  getAdminFinanceOverviewSql,
  getCreatorEarningsSummarySql,
  getCreatorMediaByVideoIdSql,
  getLatestVideoDeletionJobSql,
  getPaymentByIdSql,
  getPaymentStatusSnapshotSql,
  getPublicMetricsSnapshotSql,
  getStreamAuthContextSql,
  getThumbnailAssetSql,
  getUserEntitlementsSql,
  getWalletSnapshotSql,
  isWebhookProcessedSql,
  listVideoDeletionJobsSql,
  precheckCreateOrderSql,
  recordVideoViewOnceSql,
  recordWebhookOnlyOrFailureSql,
  refundPaymentAtomicSql,
  requestCreatorPayoutAtomicSql,
  savePendingPaymentOrderSql,
  saveThumbnailAssetSql,
  spendCreditsAtomicSql,
  syncCreatorFollowSql,
  updatePayoutStatusSql,
  updatePlatformSettingsSql,
  updatePlaybackProgressSql,
  updateVideoDeletionJobSql,
  upsertCreatorMediaSql,
  upsertTrialEntitlementSql,
} from '../src/db/ledgerRepository.ts';
import { getOrCreateSqlUser } from '../src/db/users.ts';
import {
  buildCloudflareHlsUrl,
  createCloudflareTusDirectUpload,
  deleteCloudflareVideo,
  getCloudflareVideoStatus,
  getOrEnableCloudflareDownload,
  isCloudflareSigningConfigured,
  isCloudflareStreamConfigured,
  signCloudflareStreamToken,
} from './cloudflareStream.ts';
import {
  VALID_RESTORABLE_STATUSES,
  buildAssetRefFingerprint,
  buildCanonicalSourceKey,
  deleteFileIfExists,
  firestoreCommitVideoFields,
  firestoreDeleteDocument,
  firestoreGetDocument,
  getExternalPlatformWarning,
  isExternalLinkProvider,
  normalizeMediaSource,
  validateExternalProviderAssetRef,
  validatePrivateStorageAssetRef,
  verifyExclusiveLocalThumbnail,
  type NormalizedMediaProvider,
} from './mediaLifecycle.ts';
import { inspectUniversalVideoLink, safePublicFetch } from './videoInspector.ts';
import {
  extractDownloadableMediaFromUrl,
  type ExtractedDownloadVariant,
  type MediaExtractionOutcome,
} from './mediaExtractor.ts';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };
import { extractYouTubeEmbedTarget } from '../src/utils/youtube.ts';
import {
  extractFacebookVideoUrl,
  getFacebookEmbedUrl,
} from '../src/utils/facebook.ts';
import {
  extractArchiveOrgInfo,
  extractBilibiliInfo,
  extractDailymotionVideoId,
  extractGoogleDriveFileInfo,
  extractInstagramPostInfo,
  extractLoomInfo,
  extractOdyseeInfo,
  extractRumbleInfo,
  extractStreamableId,
  extractTikTokVideoInfo,
  extractTwitchRef,
  extractVimeoVideoRef,
  extractXPostInfo,
  inferDirectFormatFromUrl,
} from '../src/services/videoImport/adapters.ts';
import { parseStrictHttpsUrl } from '../src/services/videoImport/urlGuards.ts';
import type {
  AdminVideoAssetInfo,
  ContentStatus,
  DirectStreamFormat,
  PaymentGatewayMode,
  PaymentOrderRecord,
  PaymentPurpose,
  VideoAssetProvider,
  VideoDeletionJobRecord,
} from '../src/types/vyora';

dotenv.config();

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let cachedFirebaseCerts: { certs: Record<string, string>; expiresAtMs: number } | null = null;

async function getFirebasePublicCerts(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && cachedFirebaseCerts && now < cachedFirebaseCerts.expiresAtMs) {
    return cachedFirebaseCerts.certs;
  }
  const res = await fetch(FIREBASE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public certificates (${res.status}).`);
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
  const maxAgeSeconds = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  const certs = (await res.json()) as Record<string, string>;
  cachedFirebaseCerts = {
    certs,
    expiresAtMs: now + Math.max(60, maxAgeSeconds) * 1000,
  };
  return certs;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf-8')) as T;
  } catch {
    return null;
  }
}

async function verifyFirebaseIdToken(idToken: string): Promise<AuthenticatedUser | null> {
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) return null;

  const header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown }>(headerB64);
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }

  let certs = await getFirebasePublicCerts(false);
  let certPem = certs[header.kid];
  if (!certPem) {
    certs = await getFirebasePublicCerts(true);
    certPem = certs[header.kid];
  }
  if (typeof certPem !== 'string' || !certPem.includes('BEGIN CERTIFICATE')) {
    return null;
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf-8');
  const signatureBuf = Buffer.from(signatureB64, 'base64url');
  if (!crypto.verify('RSA-SHA256', signingInput, certPem, signatureBuf)) {
    return null;
  }

  const payload = decodeBase64UrlJson<{
    aud?: unknown;
    iss?: unknown;
    sub?: unknown;
    exp?: unknown;
    iat?: unknown;
    auth_time?: unknown;
    email?: unknown;
    email_verified?: unknown;
  }>(payloadB64);
  if (!payload) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${firebaseConfig.projectId}`;
  if (
    payload.aud !== firebaseConfig.projectId ||
    payload.iss !== expectedIssuer ||
    typeof payload.sub !== 'string' ||
    payload.sub.length === 0 ||
    payload.sub.length > 128 ||
    typeof payload.exp !== 'number' ||
    payload.exp <= nowSec ||
    typeof payload.iat !== 'number' ||
    payload.iat > nowSec + 300 ||
    typeof payload.auth_time !== 'number' ||
    payload.auth_time > nowSec + 300
  ) {
    return null;
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    emailVerified: Boolean(payload.email_verified),
    rawIdToken: idToken,
  };
}

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const BOOTSTRAPPED_ADMIN_EMAIL = 'parjojuminet@gmail.com';
const PREVIEW_MAX_SEGMENT_INDEX = 29; // 30 segments * 10s = 300s (5 minutes)
const FULL_MAX_SEGMENT_INDEX = 35; // 36 segments * 10s = 360s demo master

const PLAYBACK_SECRET = (() => {
  if (process.env.PLAYBACK_TOKEN_SECRET && process.env.PLAYBACK_TOKEN_SECRET.length >= 16) {
    return process.env.PLAYBACK_TOKEN_SECRET;
  }
  const persistentSeed = [
    process.env.DATABASE_URL,
    process.env.MIDTRANS_SERVER_KEY,
    process.env.PAYPAL_CLIENT_SECRET,
    process.env.CLOUDFLARE_API_TOKEN,
    process.env.CLOUDFLARE_STREAM_SIGNING_PRIVATE_KEY,
    process.env.VERCEL_PROJECT_ID,
    firebaseConfig.projectId,
    firebaseConfig.firestoreDatabaseId,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('|');
  if (persistentSeed.length >= 16) {
    return crypto
      .createHash('sha256')
      .update(`deloken-playback-key:${persistentSeed}`)
      .digest('hex');
  }
  return crypto.randomBytes(32).toString('hex');
})();

const PRIVATE_MEDIA_DIR =
  process.env.VERCEL === '1'
    ? path.resolve(os.tmpdir(), 'deloken_private_media')
    : path.resolve(process.cwd(), 'private_media');
const UPLOADS_DIR = path.resolve(PRIVATE_MEDIA_DIR, 'uploads');
const CHUNK_UPLOADS_DIR = path.resolve(UPLOADS_DIR, '.chunks');
const THUMBNAILS_DIR = path.resolve(PRIVATE_MEDIA_DIR, 'thumbnails');
const ALLOWED_STREAMS = new Set(['stream-cinema', 'stream-doc', 'uploaded-file']);
const ALLOWED_QUALITIES = new Set(['720p', '480p']);

const ALLOWED_VIDEO_MIME: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
  'video/mp4v-es': '.m4v',
  'video/x-matroska': '.mkv',
  'video/ogg': '.ogv',
  'video/3gpp': '.3gp',
  'video/x-msvideo': '.avi',
  'video/avi': '.avi',
};

const ALLOWED_VIDEO_EXTENSIONS: Record<string, { ext: string; mime: string }> = {
  '.mp4': { ext: '.mp4', mime: 'video/mp4' },
  '.m4v': { ext: '.m4v', mime: 'video/mp4' },
  '.webm': { ext: '.webm', mime: 'video/webm' },
  '.mov': { ext: '.mov', mime: 'video/quicktime' },
  '.mkv': { ext: '.mkv', mime: 'video/x-matroska' },
  '.ogv': { ext: '.ogv', mime: 'video/ogg' },
  '.3gp': { ext: '.3gp', mime: 'video/3gpp' },
  '.avi': { ext: '.avi', mime: 'video/x-msvideo' },
};

function resolveUploadedVideoSpec(
  rawContentType: string,
  rawFileName: string
): { ext: string; mime: string } | null {
  const mime = rawContentType.split(';')[0].trim().toLowerCase();
  if (ALLOWED_VIDEO_MIME[mime]) {
    return { ext: ALLOWED_VIDEO_MIME[mime], mime };
  }
  const fileExt = path.extname(rawFileName.trim().toLowerCase());
  if (fileExt && ALLOWED_VIDEO_EXTENSIONS[fileExt]) {
    return ALLOWED_VIDEO_EXTENSIONS[fileExt];
  }
  if (mime === 'application/octet-stream' || mime === '') {
    return fileExt && ALLOWED_VIDEO_EXTENSIONS[fileExt]
      ? ALLOWED_VIDEO_EXTENSIONS[fileExt]
      : null;
  }
  return null;
}

function buildSafeUploadSlug(rawName: string): string {
  const stripped = rawName.replace(/\.[^/.]+$/, '');
  const cleaned = stripped
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned.length >= 2 ? cleaned.toLowerCase() : 'deloken-media';
}

const ALLOWED_IMAGE_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

interface AuthenticatedUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  rawIdToken: string;
}

interface AuthedRequest extends Request {
  user?: AuthenticatedUser;
}

interface PlaybackTokenPayload {
  v: 1;
  uid: string;
  videoId: string;
  streamKey: string;
  mode: 'preview' | 'full';
  maxSeg: number;
  exp: number;
  jti: string;
  fileRef?: string;
  mimeType?: string;
  creatorPreview?: boolean;
}

const blockedVideoStatuses = new Map<
  string,
  'archived' | 'deletion_pending' | 'deleted'
>();

async function saveDeletionJob(job: VideoDeletionJobRecord): Promise<VideoDeletionJobRecord> {
  if (isSqlConfigured()) {
    return createVideoDeletionJobSql(job);
  }
  return withLedgerLock(async () => {
    const ledger = loadLedger();
    const jobs = ledger.videoDeletionJobs ?? [];
    ledger.videoDeletionJobs = [job, ...jobs].slice(0, 200);
    saveLedger(ledger);
    return job;
  });
}

async function patchDeletionJob(
  operationId: string,
  patch: Partial<Omit<VideoDeletionJobRecord, 'operationId' | 'videoId'>>
): Promise<void> {
  if (isSqlConfigured()) {
    await updateVideoDeletionJobSql(operationId, patch);
    return;
  }
  await withLedgerLock(async () => {
    const ledger = loadLedger();
    const jobs = ledger.videoDeletionJobs ?? [];
    ledger.videoDeletionJobs = jobs.map((j) =>
      j.operationId === operationId ? { ...j, ...patch } : j
    );
    saveLedger(ledger);
  });
}

async function fetchLatestDeletionJob(
  videoId: string
): Promise<VideoDeletionJobRecord | null> {
  if (isSqlConfigured()) {
    return getLatestVideoDeletionJobSql(videoId);
  }
  const ledger = loadLedger();
  return (
    (ledger.videoDeletionJobs ?? [])
      .filter((j) => j.videoId === videoId)
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))[0] ?? null
  );
}

async function fetchDeletionJobs(limitCount = 40): Promise<VideoDeletionJobRecord[]> {
  if (isSqlConfigured()) {
    return listVideoDeletionJobsSql(limitCount);
  }
  const ledger = loadLedger();
  return (ledger.videoDeletionJobs ?? [])
    .slice()
    .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))
    .slice(0, limitCount);
}

async function fetchStoredMediaBinding(
  videoId: string
): Promise<CreatorMediaBinding | null> {
  if (isSqlConfigured()) {
    return getCreatorMediaByVideoIdSql(videoId);
  }
  const ledger = loadLedger();
  return ledger.creatorMedia?.[videoId] ?? null;
}

async function removeStoredMediaBinding(
  videoId: string
): Promise<{ deletedCount: number }> {
  if (isSqlConfigured()) {
    return deleteCreatorMediaByVideoIdSql(videoId);
  }
  return withLedgerLock(async () => {
    const ledger = loadLedger();
    if (ledger.creatorMedia && ledger.creatorMedia[videoId]) {
      delete ledger.creatorMedia[videoId];
      saveLedger(ledger);
      return { deletedCount: 1 };
    }
    return { deletedCount: 0 };
  });
}

async function isPlaybackBlockedForToken(payload: PlaybackTokenPayload): Promise<boolean> {
  if (blockedVideoStatuses.has(payload.videoId)) {
    return true;
  }
  try {
    const latestJob = await fetchLatestDeletionJob(payload.videoId);
    if (
      latestJob &&
      (latestJob.status === 'pending' ||
        latestJob.status === 'asset_deleted' ||
        latestJob.status === 'metadata_deleted' ||
        latestJob.status === 'completed')
    ) {
      blockedVideoStatuses.set(payload.videoId, 'deleted');
      return true;
    }
  } catch {
    // Fall through to Firestore check
  }
  if (!payload.creatorPreview) {
    const resolved = await resolveServerVideoState(
      payload.videoId,
      firebaseConfig.projectId,
      firebaseConfig.firestoreDatabaseId
    );
    if (resolved.state !== 'published') {
      return true;
    }
  }
  return false;
}

function isValidSafeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 128 &&
    /^[a-zA-Z0-9_-]+$/.test(value)
  );
}

function getIdempotencyKey(req: Request): string | undefined {
  const headerKey = req.headers['idempotency-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length >= 6 && headerKey.length <= 128) {
    return headerKey.trim();
  }
  const bodyKey = (req.body as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
  if (typeof bodyKey === 'string' && bodyKey.trim().length >= 6 && bodyKey.length <= 128) {
    return bodyKey.trim();
  }
  return undefined;
}

function pickStreamKey(videoId: string, category?: string): string {
  if (
    category === 'Documentary' ||
    category === 'Education' ||
    videoId.includes('caldera') ||
    videoId.includes('ocean') ||
    videoId.includes('optics')
  ) {
    return 'stream-doc';
  }
  return 'stream-cinema';
}

function signPlaybackToken(payload: PlaybackTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', PLAYBACK_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyPlaybackToken(token: string): PlaybackTokenPayload | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', PLAYBACK_SECRET)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf-8')
    ) as PlaybackTokenPayload;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.exp !== 'number' ||
      Date.now() > parsed.exp ||
      !ALLOWED_STREAMS.has(parsed.streamKey)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function signSandboxOrderToken(paymentId: string, userId: string, amount: number): string {
  return crypto
    .createHmac('sha256', PLAYBACK_SECRET)
    .update(`sandbox:${paymentId}:${userId}:${amount}`)
    .digest('hex');
}

interface MaterialDownloadTokenPayload {
  v: 1;
  kind: 'remote' | 'local_file';
  target: string;
  filename: string;
  mimeType: string;
  videoId?: string;
  creatorPreview?: boolean;
  exp: number;
  jti: string;
}

const MATERIAL_TOKEN_TTL_MS = 20 * 60 * 1000;
const materialExtractBucket = new Map<string, { count: number; resetAt: number }>();

function rateLimitMaterialExtract(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  if (materialExtractBucket.size > 1500) {
    for (const [k, v] of materialExtractBucket.entries()) {
      if (now > v.resetAt) materialExtractBucket.delete(k);
    }
  }
  const entry = materialExtractBucket.get(ip);
  if (!entry || now > entry.resetAt) {
    materialExtractBucket.set(ip, { count: 1, resetAt: now + 60_000 });
    next();
    return;
  }
  entry.count += 1;
  if (entry.count > 30) {
    res.status(429).json({
      ok: false,
      error: 'Terlalu banyak permintaan ekstraksi tautan. Tunggu 1 menit lalu coba lagi.',
    });
    return;
  }
  next();
}

function sanitizeDownloadFilename(rawTitle: string, formatHint: string): string {
  const extMap: Record<string, string> = {
    mp4: '.mp4',
    webm: '.webm',
    mov: '.mov',
    m4v: '.m4v',
    mkv: '.mkv',
  };
  const ext = extMap[formatHint.toLowerCase()] || '.mp4';
  const base = rawTitle
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 72)
    .toLowerCase();
  const safeBase = base.length >= 2 ? base : 'video';
  return safeBase.startsWith('deloken-') ? `${safeBase}${ext}` : `deloken-${safeBase}${ext}`;
}

function signMaterialDownloadToken(payload: MaterialDownloadTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', PLAYBACK_SECRET)
    .update(`mat:${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyMaterialDownloadToken(token: string): MaterialDownloadTokenPayload | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', PLAYBACK_SECRET)
    .update(`mat:${encoded}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf-8')
    ) as MaterialDownloadTokenPayload;
    if (
      !parsed ||
      parsed.v !== 1 ||
      (parsed.kind !== 'remote' && parsed.kind !== 'local_file') ||
      typeof parsed.target !== 'string' ||
      !parsed.target ||
      typeof parsed.filename !== 'string' ||
      !parsed.filename ||
      typeof parsed.exp !== 'number' ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function mapVariantsWithSignedDownloads(
  variants: ExtractedDownloadVariant[],
  baseTitle: string,
  opts?: { videoId?: string; creatorPreview?: boolean }
) {
  const now = Date.now();
  return variants.flatMap((v) => {
    const filename = sanitizeDownloadFilename(baseTitle, v.format);
    if (v.localFileRef) {
      const token = signMaterialDownloadToken({
        v: 1,
        kind: 'local_file',
        target: v.localFileRef,
        filename,
        mimeType: v.mimeType || 'video/mp4',
        videoId: opts?.videoId,
        creatorPreview: opts?.creatorPreview,
        exp: now + MATERIAL_TOKEN_TTL_MS,
        jti: crypto.randomUUID(),
      });
      return [
        {
          id: v.id,
          label: v.label,
          quality: v.quality,
          format: v.format,
          mimeType: v.mimeType,
          sizeBytes: v.sizeBytes,
          recommended: v.recommended,
          filename,
          downloadUrl: `/api/materials/download?token=${encodeURIComponent(token)}`,
        },
      ];
    }

    if (v.directUrl) {
      const guard = parseStrictHttpsUrl(v.directUrl, {
        allowBareHostname: false,
        allowLocalHttp: false,
      });
      if (!guard.ok) return [];
      const token = signMaterialDownloadToken({
        v: 1,
        kind: 'remote',
        target: guard.url.toString(),
        filename,
        mimeType: v.mimeType || 'video/mp4',
        videoId: opts?.videoId,
        creatorPreview: opts?.creatorPreview,
        exp: now + MATERIAL_TOKEN_TTL_MS,
        jti: crypto.randomUUID(),
      });
      let browserDirectUrl = guard.url.toString();
      try {
        const directParsed = new URL(browserDirectUrl);
        if (directParsed.hostname.toLowerCase().endsWith('.fbcdn.net')) {
          directParsed.searchParams.set('dl', '1');
          browserDirectUrl = directParsed.toString();
        }
      } catch {
        // Keep verified URL
      }
      return [
        {
          id: v.id,
          label: v.label,
          quality: v.quality,
          format: v.format,
          mimeType: v.mimeType,
          sizeBytes: v.sizeBytes,
          recommended: v.recommended,
          filename,
          downloadUrl: `/api/materials/download?token=${encodeURIComponent(token)}`,
          directUrl: browserDirectUrl,
        },
      ];
    }

    return [];
  });
}

function buildCanonicalUrlForBinding(binding: CreatorMediaBinding): string | null {
  const ref = binding.assetRef.trim();
  switch (binding.provider) {
    case 'facebook':
      return extractFacebookVideoUrl(ref);
    case 'instagram': {
      const ig = extractInstagramPostInfo(ref);
      return ig?.canonicalUrl ?? null;
    }
    case 'x': {
      const xp = extractXPostInfo(ref);
      return xp?.canonicalUrl ?? null;
    }
    case 'tiktok': {
      const tt = extractTikTokVideoInfo(ref);
      return tt?.canonicalUrl ?? null;
    }
    case 'streamable': {
      const stId = extractStreamableId(ref);
      return stId ? `https://streamable.com/${stId}` : null;
    }
    case 'vimeo': {
      const vm = extractVimeoVideoRef(ref);
      return vm ? vm.canonicalUrl : null;
    }
    case 'google_drive': {
      const gd =
        extractGoogleDriveFileInfo(ref) || extractGoogleDriveFileInfo(`google_drive:${ref}`);
      return gd ? gd.canonicalUrl : null;
    }
    case 'archive_org': {
      const ao =
        extractArchiveOrgInfo(ref) || extractArchiveOrgInfo(`archive_org:${ref}`);
      return ao ? ao.canonicalUrl : null;
    }
    case 'youtube': {
      const yt = extractYouTubeEmbedTarget(ref);
      if (yt?.kind === 'video') {
        return `https://www.youtube.com/watch?v=${yt.videoId}`;
      }
      return null;
    }
    case 'direct_video': {
      const clean = ref.startsWith('direct:') ? ref.slice('direct:'.length).trim() : ref;
      const g = parseStrictHttpsUrl(clean, { allowBareHostname: false });
      return g.ok ? g.url.toString() : null;
    }
    case 'html_embed': {
      const clean = ref.startsWith('html:') ? ref.slice('html:'.length).trim() : ref;
      const g = parseStrictHttpsUrl(clean, { allowBareHostname: false });
      return g.ok ? g.url.toString() : null;
    }
    default: {
      if (ref.startsWith('http://') || ref.startsWith('https://')) {
        const g = parseStrictHttpsUrl(ref, { allowBareHostname: false });
        return g.ok ? g.url.toString() : null;
      }
      return null;
    }
  }
}

// Simple per-IP rate limiter for API routes
const rateBucket = new Map<string, { count: number; resetAt: number }>();
function rateLimitApi(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  if (rateBucket.size > 2000) {
    for (const [k, v] of rateBucket.entries()) {
      if (now > v.resetAt) {
        rateBucket.delete(k);
      }
    }
  }
  const entry = rateBucket.get(ip);
  if (!entry || now > entry.resetAt) {
    rateBucket.set(ip, { count: 1, resetAt: now + 60_000 });
    next();
    return;
  }
  entry.count += 1;
  if (entry.count > 240) {
    res.status(429).json({ error: 'Too many requests. Please slow down.' });
    return;
  }
  next();
}

async function extractUserFromBearer(req: Request): Promise<AuthenticatedUser | null> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const idToken = header.slice(7).trim();
  if (!idToken) return null;
  try {
    return await verifyFirebaseIdToken(idToken);
  } catch {
    return null;
  }
}

async function optionalAuth(
  req: AuthedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const user = await extractUserFromBearer(req);
  if (user) req.user = user;
  next();
}

async function requireAuth(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = await extractUserFromBearer(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  try {
    if (isSqlConfigured()) {
      await getOrCreateSqlUser(user.uid, user.email);
    }
  } catch (err) {
    console.error('SQL user sync failed during requireAuth:', err);
  }
  req.user = user;
  next();
}

async function isServerAdmin(user: AuthenticatedUser): Promise<boolean> {
  if (!user.emailVerified) return false;
  if (user.email === BOOTSTRAPPED_ADMIN_EMAIL) return true;
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/databases/${encodeURIComponent(
      firebaseConfig.firestoreDatabaseId
    )}/documents/admins/${encodeURIComponent(user.uid)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${user.rawIdToken}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function requireAdmin(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = await extractUserFromBearer(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const ok = await isServerAdmin(user);
  if (!ok) {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  req.user = user;
  next();
}

async function resolveFirestoreVideoAssetForUser(
  videoId: string,
  userIdToken: string
): Promise<CreatorMediaBinding | null> {
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/databases/${encodeURIComponent(
      firebaseConfig.firestoreDatabaseId
    )}/documents/video_assets/${encodeURIComponent(videoId)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${userIdToken}` },
    });
    if (!res.ok) return null;
    const doc = (await res.json()) as {
      fields?: Record<string, { stringValue?: string }>;
    };
    const f = doc.fields;
    if (!f?.assetRef?.stringValue || !f?.creatorId?.stringValue) return null;

    const rawProvider = f.provider?.stringValue || 'private_storage';
    const rawRef = f.assetRef.stringValue;
    const normalized = normalizeMediaSource(rawProvider, rawRef);
    const provider: CreatorMediaBinding['provider'] =
      normalized.provider === 'unknown' ? 'private_storage' : normalized.provider;
    const assetRef = normalized.assetRef;

    return {
      videoId,
      creatorId: f.creatorId.stringValue,
      provider,
      assetRef,
      updatedAtIso: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function safeResolveMediaFile(
  streamKey: string,
  quality: string,
  fileName: string
): string | null {
  if (!ALLOWED_STREAMS.has(streamKey) || !ALLOWED_QUALITIES.has(quality)) {
    return null;
  }
  const baseDir = path.resolve(PRIVATE_MEDIA_DIR, streamKey, quality);
  const target = path.resolve(baseDir, fileName);
  if (!target.startsWith(baseDir + path.sep)) {
    return null;
  }
  return target;
}

function safeResolveUploadedAsset(
  baseRoot: string,
  uid: string,
  fileName: string
): string | null {
  if (!isValidSafeId(uid) || !/^[a-zA-Z0-9._-]+$/.test(fileName)) {
    return null;
  }
  const userDir = path.resolve(baseRoot, uid);
  const target = path.resolve(userDir, fileName);
  if (!target.startsWith(userDir + path.sep)) {
    return null;
  }
  return target;
}

export function createApiApp(): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api', (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use('/api', rateLimitApi);

  // Authenticated Creator Media Upload (Binary video up to 100MB, JPEG/PNG/WEBP up to 5MB)
  app.post(
    '/api/creator/upload-media',
    requireAuth,
    express.raw({
      type: [
        'video/mp4',
        'video/webm',
        'video/quicktime',
        'video/x-m4v',
        'video/mp4v-es',
        'video/x-matroska',
        'video/ogg',
        'video/3gpp',
        'video/x-msvideo',
        'video/avi',
        'application/octet-stream',
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
      ],
      limit: '100mb',
    }),
    async (req: AuthedRequest, res) => {
      const uid = req.user!.uid;
      if (!isValidSafeId(uid)) {
        res.status(400).json({ error: 'Invalid user identifier.' });
        return;
      }

      const contentType = String(req.headers['content-type'] || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const bodyBuffer = Buffer.isBuffer(req.body) ? req.body : null;

      if (!bodyBuffer || bodyBuffer.length === 0) {
        res.status(400).json({
          error:
            'Empty file upload. Select a valid video (MP4/WebM/MOV/MKV/M4V) or JPEG/PNG/WEBP image.',
        });
        return;
      }

      const rawNameHeader = String(
        req.headers['x-deloken-original-filename'] ||
          req.headers['x-deloken-filename'] ||
          req.headers['x-vyora-filename'] ||
          'media'
      );
      const imageExt = ALLOWED_IMAGE_MIME[contentType];
      const videoSpec = !imageExt ? resolveUploadedVideoSpec(contentType, rawNameHeader) : null;

      if (!videoSpec && !imageExt) {
        res.status(400).json({
          error:
            'Unsupported media format. Allowed: MP4, M4V, WebM, MOV, MKV, OGV, 3GP, JPG, PNG, WEBP.',
        });
        return;
      }

      if (imageExt && bodyBuffer.length > 5 * 1024 * 1024) {
        res.status(413).json({ error: 'Thumbnail image exceeds 5MB limit.' });
        return;
      }

      const baseSlug = buildSafeUploadSlug(rawNameHeader);
      const uniqueName = `${baseSlug}-${Date.now().toString(36)}-${crypto
        .randomBytes(3)
        .toString('hex')}${videoSpec?.ext || imageExt}`;

      if (videoSpec) {
        const contentSha256 = crypto
          .createHash('sha256')
          .update(bodyBuffer)
          .digest('hex');

        const dup = await findDuplicateCreatorMediaSql({ contentSha256 });
        if (dup) {
          res.status(409).json({
            error:
              'Video yang identik sudah pernah diunggah sebelumnya (file memori sama, meskipun nama file berbeda). Unggah ditolak untuk mencegah duplikasi konten.',
            code: 'DUPLICATE_MEDIA_FILE',
            matchedBy: dup.matchedBy,
            existingVideoId: dup.videoId,
          });
          return;
        }

        const target = safeResolveUploadedAsset(UPLOADS_DIR, uid, uniqueName);
        if (!target) {
          res.status(400).json({ error: 'Invalid upload path.' });
          return;
        }
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, bodyBuffer);
        } catch (err) {
          res.status(503).json({
            error:
              err instanceof Error
                ? `Video upload storage unavailable: ${err.message}. Use YouTube, Facebook, or Cloudflare Stream.`
                : 'Video file storage unavailable in serverless mode.',
          });
          return;
        }
        res.json({
          kind: 'video',
          provider: 'private_storage',
          assetRef: `private/uploads/${uid}/${uniqueName}`,
          mimeType: videoSpec.mime,
          sizeBytes: bodyBuffer.length,
          contentSha256,
        });
        return;
      }

      const target = safeResolveUploadedAsset(THUMBNAILS_DIR, uid, uniqueName);
      if (!target) {
        res.status(400).json({ error: 'Invalid thumbnail upload path.' });
        return;
      }

      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bodyBuffer);
      } catch {
        // Non-fatal in serverless read-only filesystem when SQL thumbnail store is active
      }

      if (!isSqlConfigured()) {
        res.status(503).json({
          error: 'Database PostgreSQL belum dihubungkan. Set DATABASE_URL di Vercel untuk menyimpan cover thumbnail.',
        });
        return;
      }

      await saveThumbnailAssetSql({
        key: `thumb:${uid}:${uniqueName}`,
        creatorId: uid,
        mimeType: contentType,
        base64Data: bodyBuffer.toString('base64'),
        updatedAtIso: new Date().toISOString(),
      });

      res.json({
        kind: 'thumbnail',
        thumbnailUrl: `/api/media/thumb/${encodeURIComponent(uid)}/${encodeURIComponent(
          uniqueName
        )}`,
        mimeType: contentType,
        sizeBytes: bodyBuffer.length,
      });
    }
  );

  // Chunked Binary Video Upload (for 8MB-100MB local files so requests stay well below Cloud Run 32MB limit)
  app.post(
    '/api/creator/upload-media/chunk',
    requireAuth,
    express.raw({ type: 'application/octet-stream', limit: '20mb' }),
    async (req: AuthedRequest, res) => {
      const uid = req.user!.uid;
      const uploadId = String(req.headers['x-upload-id'] || '').trim();
      const chunkIndexRaw = String(req.headers['x-chunk-index'] || '').trim();
      if (!isValidSafeId(uid) || !isValidSafeId(uploadId) || !/^\d{1,3}$/.test(chunkIndexRaw)) {
        res.status(400).json({ error: 'Invalid chunk upload headers.' });
        return;
      }
      const chunkIndex = Number(chunkIndexRaw);
      const bodyBuffer = Buffer.isBuffer(req.body) ? req.body : null;
      if (!bodyBuffer || bodyBuffer.length === 0) {
        res.status(400).json({ error: 'Empty upload chunk.' });
        return;
      }

      const sessionDir = path.resolve(CHUNK_UPLOADS_DIR, uid, uploadId);
      const rootUidDir = path.resolve(CHUNK_UPLOADS_DIR, uid);
      if (!sessionDir.startsWith(rootUidDir + path.sep) || !fs.existsSync(sessionDir)) {
        res.status(404).json({ error: 'Upload session not found or expired.' });
        return;
      }

      try {
        const partFile = path.resolve(sessionDir, `chunk_${String(chunkIndex).padStart(4, '0')}.part`);
        if (!partFile.startsWith(sessionDir + path.sep)) {
          res.status(400).json({ error: 'Invalid chunk path.' });
          return;
        }
        fs.writeFileSync(partFile, bodyBuffer);
        res.json({ ok: true, chunkIndex, sizeBytes: bodyBuffer.length });
      } catch (err) {
        res.status(503).json({
          error:
            err instanceof Error
              ? `Chunk storage failed: ${err.message}`
              : 'Unable to store video chunk.',
        });
      }
    }
  );

  app.get('/api/media/thumb/:uid/:fileName', async (req, res) => {
    const { uid, fileName } = req.params;
    const target = safeResolveUploadedAsset(THUMBNAILS_DIR, uid, fileName);
    if (!target) {
      res.status(400).json({ error: 'Invalid thumbnail path.' });
      return;
    }

    try {
      if (fs.existsSync(target)) {
        const ext = path.extname(fileName).toLowerCase();
        const mime =
          ext === '.png'
            ? 'image/png'
            : ext === '.webp'
            ? 'image/webp'
            : 'image/jpeg';
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        const stream = fs.createReadStream(target);
        stream.on('error', () => {
          if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to read thumbnail file.' });
          }
        });
        stream.pipe(res);
        return;
      }

      if (!isSqlConfigured()) {
        res.status(404).json({ error: 'Thumbnail not found.' });
        return;
      }

      const sqlThumb = await getThumbnailAssetSql(`thumb:${uid}:${fileName}`);
      if (!sqlThumb) {
        res.status(404).json({ error: 'Thumbnail not found.' });
        return;
      }

      const buf = Buffer.from(sqlThumb.base64Data, 'base64');
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buf);
      } catch {
        // Non-fatal if disk cache write fails
      }

      res.setHeader('Content-Type', sqlThumb.mimeType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to load thumbnail asset.',
        });
      }
    }
  });

  app.use(express.json({ limit: '128kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      databaseConfigured: isSqlConfigured(),
      previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
      accessDaysDuration: 30,
      gateways: {
        paypalConfigured: isPayPalConfigured(),
        paypalPaymentLinkConfigured: Boolean(getPayPalPaymentLink()),
        midtransQrisConfigured: isMidtransConfigured(),
        sandboxPreviewAllowed: !IS_PRODUCTION,
      },
      media: {
        cloudflareStreamConfigured: isCloudflareStreamConfigured(),
        cloudflareSigningConfigured: isCloudflareSigningConfigured(),
      },
      serverTimeIso: new Date().toISOString(),
    });
  });

  // =========================================================================
  // CHUNKED LOCAL UPLOAD INIT & COMPLETE + CLOUDFLARE STREAM DIRECT UPLOAD
  // =========================================================================

  const normalizeSha256Input = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const clean = raw.trim().toLowerCase();
    return /^[a-f0-9]{64}$/.test(clean) ? clean : null;
  };

  const computeFileSha256Hex = (filePath: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });

  app.post('/api/creator/upload-media/init', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.user!.uid;
    if (!isValidSafeId(uid)) {
      res.status(400).json({ error: 'Invalid user identifier.' });
      return;
    }

    const { filename, mimeType, totalBytes, totalChunks, contentSha256 } = req.body as {
      filename?: unknown;
      mimeType?: unknown;
      totalBytes?: unknown;
      totalChunks?: unknown;
      contentSha256?: unknown;
    };

    const safeFilename = typeof filename === 'string' ? filename.slice(0, 180) : 'video.mp4';
    const safeMime = typeof mimeType === 'string' ? mimeType : '';
    const spec = resolveUploadedVideoSpec(safeMime, safeFilename);
    if (!spec) {
      res.status(400).json({
        error: 'Unsupported video format. Allowed: MP4, M4V, WebM, MOV, MKV, OGV, 3GP.',
      });
      return;
    }

    if (
      typeof totalBytes !== 'number' ||
      !Number.isFinite(totalBytes) ||
      totalBytes < 1 ||
      totalBytes > 100 * 1024 * 1024
    ) {
      res.status(400).json({ error: 'Local upload size must be between 1 byte and 100 MB.' });
      return;
    }

    if (
      typeof totalChunks !== 'number' ||
      !Number.isInteger(totalChunks) ||
      totalChunks < 1 ||
      totalChunks > 32
    ) {
      res.status(400).json({ error: 'Invalid chunk count.' });
      return;
    }

    const normalizedSha = normalizeSha256Input(contentSha256);
    if (normalizedSha) {
      const dup = await findDuplicateCreatorMediaSql({ contentSha256: normalizedSha });
      if (dup) {
        res.status(409).json({
          error:
            'Video yang identik sudah pernah diunggah sebelumnya (file memori sama, meskipun nama file berbeda). Unggah ditolak untuk mencegah duplikasi konten.',
          code: 'DUPLICATE_MEDIA_FILE',
          matchedBy: dup.matchedBy,
          existingVideoId: dup.videoId,
        });
        return;
      }
    }

    const uploadId = `up-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const sessionDir = path.resolve(CHUNK_UPLOADS_DIR, uid, uploadId);
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.resolve(sessionDir, 'meta.json'),
        JSON.stringify({
          uid,
          filename: safeFilename,
          ext: spec.ext,
          mime: spec.mime,
          totalBytes,
          totalChunks,
          contentSha256: normalizedSha,
          createdAtMs: Date.now(),
        })
      );
      res.json({ uploadId, chunkSizeBytes: 8 * 1024 * 1024 });
    } catch (err) {
      res.status(503).json({
        error:
          err instanceof Error
            ? `Video upload storage unavailable: ${err.message}`
            : 'Unable to initialize chunked upload.',
      });
    }
  });

  app.post('/api/creator/upload-media/complete', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.user!.uid;
    const { uploadId } = req.body as { uploadId?: unknown };
    if (!isValidSafeId(uid) || !isValidSafeId(uploadId)) {
      res.status(400).json({ error: 'Invalid uploadId.' });
      return;
    }

    const rootUidDir = path.resolve(CHUNK_UPLOADS_DIR, uid);
    const sessionDir = path.resolve(rootUidDir, uploadId);
    const metaPath = path.resolve(sessionDir, 'meta.json');
    if (!sessionDir.startsWith(rootUidDir + path.sep) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }

    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as {
        filename: string;
        ext: string;
        mime: string;
        totalBytes: number;
        totalChunks: number;
      };
      const baseSlug = buildSafeUploadSlug(meta.filename);
      const uniqueName = `${baseSlug}-${Date.now().toString(36)}-${crypto
        .randomBytes(3)
        .toString('hex')}${meta.ext}`;
      const target = safeResolveUploadedAsset(UPLOADS_DIR, uid, uniqueName);
      if (!target) {
        res.status(400).json({ error: 'Invalid upload destination path.' });
        return;
      }

      fs.mkdirSync(path.dirname(target), { recursive: true });
      const outFd = fs.openSync(target, 'w');
      let assembledBytes = 0;
      try {
        for (let i = 0; i < meta.totalChunks; i += 1) {
          const partPath = path.resolve(
            sessionDir,
            `chunk_${String(i).padStart(4, '0')}.part`
          );
          if (!fs.existsSync(partPath)) {
            throw new Error(`Missing upload chunk #${i}.`);
          }
          const chunkBuf = fs.readFileSync(partPath);
          fs.writeSync(outFd, chunkBuf);
          assembledBytes += chunkBuf.length;
        }
      } finally {
        fs.closeSync(outFd);
      }

      fs.rmSync(sessionDir, { recursive: true, force: true });

      const contentSha256 = await computeFileSha256Hex(target);
      const dup = await findDuplicateCreatorMediaSql({ contentSha256 });
      if (dup) {
        fs.rmSync(target, { force: true });
        res.status(409).json({
          error:
            'Video yang identik sudah pernah diunggah sebelumnya (file memori sama, meskipun nama file berbeda). Unggah ditolak untuk mencegah duplikasi konten.',
          code: 'DUPLICATE_MEDIA_FILE',
          matchedBy: dup.matchedBy,
          existingVideoId: dup.videoId,
        });
        return;
      }

      res.json({
        kind: 'video',
        provider: 'private_storage',
        assetRef: `private/uploads/${uid}/${uniqueName}`,
        mimeType: meta.mime,
        sizeBytes: assembledBytes,
        contentSha256,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Failed to assemble video upload: ${err.message}`
            : 'Failed to finalize uploaded video.',
      });
    }
  });

  // =========================================================================
  // CLOUDFLARE STREAM DIRECT CREATOR UPLOAD (>100MB CHUNKED TUS + SIGNED HLS)
  // =========================================================================

  app.post(
    '/api/creator/cloudflare-direct-upload',
    requireAuth,
    async (req: AuthedRequest, res) => {
      if (!isCloudflareStreamConfigured()) {
        res.status(503).json({
          error:
            'Cloudflare Stream is not configured. Set CLOUDFLARE_STREAM_ACCOUNT_ID and CLOUDFLARE_STREAM_API_TOKEN in server Secrets.',
        });
        return;
      }

      const { uploadLength, filename, maxDurationSeconds, contentSha256 } = req.body as {
        uploadLength?: unknown;
        filename?: unknown;
        maxDurationSeconds?: unknown;
        contentSha256?: unknown;
      };

      const maxAllowedBytes = 30 * 1024 * 1024 * 1024; // 30 GB
      if (
        typeof uploadLength !== 'number' ||
        !Number.isFinite(uploadLength) ||
        uploadLength < 1024 ||
        uploadLength > maxAllowedBytes
      ) {
        res.status(400).json({
          error: 'Invalid uploadLength (expected 1 KB to 30 GB).',
        });
        return;
      }

      const normalizedSha = normalizeSha256Input(contentSha256);
      if (normalizedSha) {
        const dup = await findDuplicateCreatorMediaSql({ contentSha256: normalizedSha });
        if (dup) {
          res.status(409).json({
            error:
              'Video yang identik sudah pernah diunggah sebelumnya (file memori sama, meskipun nama file berbeda). Unggah ditolak untuk mencegah duplikasi konten.',
            code: 'DUPLICATE_MEDIA_FILE',
            matchedBy: dup.matchedBy,
            existingVideoId: dup.videoId,
          });
          return;
        }
      }

      try {
        const result = await createCloudflareTusDirectUpload({
          uploadLength,
          creatorId: req.user!.uid,
          filename: typeof filename === 'string' ? filename : undefined,
          maxDurationSeconds:
            typeof maxDurationSeconds === 'number' ? maxDurationSeconds : 21600,
        });
        res.json({
          ...result,
          provider: 'cloudflare_stream' as const,
          ...(normalizedSha ? { contentSha256: normalizedSha } : {}),
        });
      } catch (err) {
        res.status(502).json({
          error:
            err instanceof Error
              ? err.message
              : 'Failed to create Cloudflare Stream upload session.',
        });
      }
    }
  );

  app.get(
    '/api/creator/cloudflare-status/:uid',
    requireAuth,
    async (req: AuthedRequest, res) => {
      if (!isCloudflareStreamConfigured()) {
        res.status(503).json({ error: 'Cloudflare Stream is not configured.' });
        return;
      }
      const cfUid = req.params.uid;
      if (!isValidSafeId(cfUid)) {
        res.status(400).json({ error: 'Invalid Cloudflare Stream video UID.' });
        return;
      }
      try {
        const status = await getCloudflareVideoStatus(cfUid);
        res.json(status);
      } catch (err) {
        res.status(502).json({
          error:
            err instanceof Error
              ? err.message
              : 'Unable to query Cloudflare Stream video status.',
        });
      }
    }
  );

  // =========================================================================
  // PHASE 3: STREAMING AUTHORIZATION & SIGNED HLS DELIVERY
  // =========================================================================

  const inspectRateMap = new Map<string, { count: number; resetAt: number }>();

  app.post(
    '/api/creator/inspect-video-link',
    requireAuth,
    async (req: AuthedRequest, res) => {
      const uid = req.user!.uid;
      const now = Date.now();
      const bucket = inspectRateMap.get(uid);
      if (!bucket || now > bucket.resetAt) {
        inspectRateMap.set(uid, { count: 1, resetAt: now + 60_000 });
      } else {
        bucket.count += 1;
        if (bucket.count > 25) {
          res.status(429).json({
            error: 'Terlalu banyak pemeriksaan tautan dalam 1 menit. Tunggu sebentar lalu coba lagi.',
          });
          return;
        }
      }

      const { url } = req.body as { url?: unknown };
      if (typeof url !== 'string' || url.trim().length === 0 || url.trim().length > 980) {
        res.status(400).json({
          error: 'Masukkan tautan HTTPS video yang valid (maksimal 980 karakter).',
        });
        return;
      }

      try {
        const result = await inspectUniversalVideoLink(url.trim());
        const sourceKey =
          result.detected && result.provider
            ? buildCanonicalSourceKey(result.provider, result.canonicalRef)
            : null;
        if (sourceKey) {
          const dup = await findDuplicateCreatorMediaSql({ sourceKey });
          if (dup) {
            res.json({
              ...result,
              sourceKey,
              isDuplicate: true,
              duplicateVideoId: dup.videoId,
              linkStatus: 'unavailable',
              reasonCode: 'DUPLICATE_VIDEO_SOURCE',
              messageId: `Tautan atau video ${result.platformLabel} ini sudah ada di DELOKEN (ID: ${dup.videoId}). Unggahan duplikat dari sumber yang sama ditolak otomatis.`,
              messageEn: `This ${result.platformLabel} video/source is already registered on DELOKEN (ID: ${dup.videoId}). Duplicate links from the same video source are automatically rejected.`,
            });
            return;
          }
        }
        res.json({
          ...result,
          ...(sourceKey ? { sourceKey } : {}),
          isDuplicate: false,
        });
      } catch (err) {
        res.status(500).json({
          error:
            err instanceof Error
              ? err.message
              : 'Gagal memeriksa tautan video di server.',
        });
      }
    }
  );

  const ALLOWED_REGISTER_PROVIDERS = new Set<VideoAssetProvider>([
    'cloudflare_stream',
    'private_storage',
    'youtube',
    'vimeo',
    'dailymotion',
    'tiktok',
    'facebook',
    'x',
    'instagram',
    'streamable',
    'google_drive',
    'archive_org',
    'twitch',
    'rumble',
    'odysee',
    'loom',
    'bilibili',
    'html_embed',
    'direct_video',
  ]);

  app.post(
    '/api/creator/check-media-duplicate',
    requireAuth,
    async (req: AuthedRequest, res) => {
      const { provider, assetRef, contentSha256, excludeVideoId } = req.body as {
        provider?: unknown;
        assetRef?: unknown;
        contentSha256?: unknown;
        excludeVideoId?: unknown;
      };

      const normalizedSha = normalizeSha256Input(contentSha256);
      const sourceKey =
        typeof provider === 'string' && typeof assetRef === 'string'
          ? buildCanonicalSourceKey(provider, assetRef)
          : null;

      if (!normalizedSha && !sourceKey) {
        res.json({ duplicate: false, sourceKey: sourceKey ?? null });
        return;
      }

      try {
        const dup = await findDuplicateCreatorMediaSql({
          sourceKey,
          contentSha256: normalizedSha,
          excludeVideoId: isValidSafeId(excludeVideoId) ? excludeVideoId : null,
        });
        if (dup) {
          const isFile = dup.matchedBy === 'file_hash';
          res.json({
            duplicate: true,
            matchedBy: dup.matchedBy,
            existingVideoId: dup.videoId,
            sourceKey,
            messageId: isFile
              ? `File video yang identik sudah ada di DELOKEN (ID: ${dup.videoId}). Unggahan video duplikat dari memori ditolak.`
              : `Video dari tautan atau sumber yang sama sudah ada di DELOKEN (ID: ${dup.videoId}). Duplikat link ditolak.`,
            messageEn: isFile
              ? `An identical video file is already registered on DELOKEN (ID: ${dup.videoId}). Duplicate file upload rejected.`
              : `A video from the same link/source is already registered on DELOKEN (ID: ${dup.videoId}). Duplicate link rejected.`,
          });
          return;
        }
        res.json({ duplicate: false, sourceKey });
      } catch (err) {
        res.status(isSqlConfigured() ? 500 : 503).json({
          error:
            err instanceof Error ? err.message : 'Gagal memeriksa duplikasi media.',
        });
      }
    }
  );

  app.post(
    '/api/creator/register-video-media',
    requireAuth,
    async (req: AuthedRequest, res) => {
      const uid = req.user!.uid;
      const { videoId, provider, assetRef, mimeType, contentSha256 } = req.body as {
        videoId?: unknown;
        provider?: unknown;
        assetRef?: unknown;
        mimeType?: unknown;
        contentSha256?: unknown;
      };

      if (
        !isValidSafeId(videoId) ||
        typeof provider !== 'string' ||
        !ALLOWED_REGISTER_PROVIDERS.has(provider as VideoAssetProvider) ||
        typeof assetRef !== 'string' ||
        assetRef.trim().length < 3 ||
        assetRef.trim().length > 1000
      ) {
        res.status(400).json({ error: 'Invalid video media registration payload.' });
        return;
      }

      const typedProvider = provider as VideoAssetProvider;
      let trimmedRef = assetRef.trim();

      if (typedProvider === 'youtube') {
        const ytTarget = extractYouTubeEmbedTarget(trimmedRef);
        if (!ytTarget) {
          res.status(400).json({
            error:
              'Invalid YouTube link or ID. Use a standard youtube.com/watch?v=..., youtu.be/..., or youtube.com/playlist?list=... link.',
          });
          return;
        }
        trimmedRef = ytTarget.canonicalRef;
      } else if (typedProvider === 'facebook') {
        const fbUrl = extractFacebookVideoUrl(trimmedRef);
        if (!fbUrl) {
          res.status(400).json({
            error:
              'Invalid Facebook video link. Use a public facebook.com/.../videos/..., facebook.com/watch?v=..., facebook.com/reel/..., or fb.watch/... URL.',
          });
          return;
        }
        trimmedRef = fbUrl;
      } else if (typedProvider === 'vimeo') {
        const vimeo = extractVimeoVideoRef(trimmedRef);
        if (!vimeo) {
          res.status(400).json({ error: 'Invalid Vimeo video URL or ID.' });
          return;
        }
        trimmedRef = vimeo.canonicalRef;
      } else if (typedProvider === 'dailymotion') {
        const dmId = extractDailymotionVideoId(trimmedRef);
        if (!dmId) {
          res.status(400).json({ error: 'Invalid Dailymotion video URL or ID.' });
          return;
        }
        trimmedRef = dmId;
      } else if (typedProvider === 'streamable') {
        const stId = extractStreamableId(trimmedRef);
        if (!stId) {
          res.status(400).json({ error: 'Invalid Streamable video URL or ID.' });
          return;
        }
        trimmedRef = stId;
      } else if (typedProvider === 'tiktok') {
        const tt = extractTikTokVideoInfo(trimmedRef);
        if (!tt) {
          res.status(400).json({ error: 'Invalid TikTok video URL.' });
          return;
        }
        trimmedRef = tt.canonicalRef;
      } else if (typedProvider === 'x') {
        const xInfo = extractXPostInfo(trimmedRef);
        if (!xInfo) {
          res.status(400).json({ error: 'Invalid X (Twitter) status URL.' });
          return;
        }
        trimmedRef = xInfo.canonicalUrl;
      } else if (typedProvider === 'instagram') {
        const ig = extractInstagramPostInfo(trimmedRef);
        if (!ig) {
          res.status(400).json({ error: 'Invalid Instagram post or reel URL.' });
          return;
        }
        trimmedRef = ig.canonicalUrl;
      } else if (typedProvider === 'google_drive') {
        const gd =
          extractGoogleDriveFileInfo(trimmedRef) ||
          extractGoogleDriveFileInfo(`google_drive:${trimmedRef}`);
        if (!gd) {
          res.status(400).json({ error: 'Invalid Google Drive file URL or ID.' });
          return;
        }
        trimmedRef = gd.id;
      } else if (typedProvider === 'archive_org') {
        const ao =
          extractArchiveOrgInfo(trimmedRef) ||
          extractArchiveOrgInfo(`archive_org:${trimmedRef}`);
        if (!ao) {
          res.status(400).json({ error: 'Invalid Internet Archive item URL or ID.' });
          return;
        }
        trimmedRef = ao.id;
      } else if (typedProvider === 'twitch') {
        const tw = extractTwitchRef(trimmedRef);
        if (!tw) {
          res.status(400).json({ error: 'Invalid Twitch video, clip, or channel URL.' });
          return;
        }
        trimmedRef = tw.canonicalRef;
      } else if (typedProvider === 'rumble') {
        const rb = extractRumbleInfo(trimmedRef);
        if (!rb) {
          res.status(400).json({ error: 'Invalid Rumble video URL.' });
          return;
        }
        trimmedRef = rb.canonicalRef;
      } else if (typedProvider === 'odysee') {
        const od = extractOdyseeInfo(trimmedRef);
        if (!od) {
          res.status(400).json({ error: 'Invalid Odysee video URL.' });
          return;
        }
        trimmedRef = od.canonicalRef;
      } else if (typedProvider === 'loom') {
        const lm = extractLoomInfo(trimmedRef) || extractLoomInfo(`loom:${trimmedRef}`);
        if (!lm) {
          res.status(400).json({ error: 'Invalid Loom share/embed URL.' });
          return;
        }
        trimmedRef = lm.id;
      } else if (typedProvider === 'bilibili') {
        const bb = extractBilibiliInfo(trimmedRef);
        if (!bb) {
          res.status(400).json({ error: 'Invalid Bilibili video URL.' });
          return;
        }
        trimmedRef = bb.canonicalRef;
      } else if (typedProvider === 'html_embed') {
        const cleanHtmlRef = trimmedRef.startsWith('html:')
          ? trimmedRef.slice('html:'.length).trim()
          : trimmedRef;
        const guard = parseStrictHttpsUrl(cleanHtmlRef, { allowBareHostname: false });
        if (!guard.ok) {
          res.status(400).json({ error: guard.messageEn });
          return;
        }
        trimmedRef = guard.url.toString();
      } else if (typedProvider === 'direct_video') {
        const guard = parseStrictHttpsUrl(trimmedRef, { allowBareHostname: false });
        if (!guard.ok) {
          res.status(400).json({ error: guard.messageEn });
          return;
        }
        trimmedRef = guard.url.toString();
      } else if (trimmedRef.startsWith('private/uploads/')) {
        const expectedPrefix = `private/uploads/${uid}/`;
        if (!trimmedRef.startsWith(expectedPrefix)) {
          res.status(403).json({ error: 'You may only bind media uploaded by your account.' });
          return;
        }
      }

      const sourceKey = buildCanonicalSourceKey(typedProvider, trimmedRef);
      const normalizedSha = normalizeSha256Input(contentSha256);

      try {
        const dup = await findDuplicateCreatorMediaSql({
          sourceKey,
          contentSha256: normalizedSha,
          excludeVideoId: videoId,
        });
        if (dup) {
          const isFile = dup.matchedBy === 'file_hash';
          res.status(409).json({
            error: isFile
              ? `Video identik dari memori sudah ada di DELOKEN (ID: ${dup.videoId}). Pendaftaran duplikat ditolak.`
              : `Video dari tautan/sumber yang sama sudah ada di DELOKEN (ID: ${dup.videoId}). Pendaftaran duplikat ditolak.`,
            code: isFile ? 'DUPLICATE_MEDIA_FILE' : 'DUPLICATE_VIDEO_SOURCE',
            matchedBy: dup.matchedBy,
            existingVideoId: dup.videoId,
          });
          return;
        }

        await upsertCreatorMediaSql({
          videoId,
          creatorId: uid,
          provider: typedProvider,
          assetRef: trimmedRef,
          mimeType: typeof mimeType === 'string' ? mimeType.slice(0, 60) : undefined,
          sourceKey: sourceKey ?? undefined,
          contentSha256: normalizedSha ?? undefined,
          updatedAtIso: new Date().toISOString(),
        });
        res.json({ ok: true, videoId });
      } catch (err) {
        res.status(isSqlConfigured() ? 500 : 503).json({
          error:
            err instanceof Error ? err.message : 'Failed to save video media mapping.',
        });
      }
    }
  );

  const normalizeSyncMediaEntry = (
    rawProvider: unknown,
    rawAssetRef: unknown
  ): { provider: VideoAssetProvider; assetRef: string } | null => {
    if (typeof rawAssetRef !== 'string' || rawAssetRef.trim().length < 3) {
      return null;
    }
    const normalized = normalizeMediaSource(
      typeof rawProvider === 'string' ? rawProvider : 'private_storage',
      rawAssetRef
    );
    if (normalized.provider === 'unknown') return null;
    if (normalized.provider === 'cloudflare_stream') {
      return isValidSafeId(normalized.assetRef) ? { provider: 'cloudflare_stream', assetRef: normalized.assetRef } : null;
    }
    if (normalized.provider === 'private_storage') {
      return normalized.assetRef.startsWith('private/uploads/') ||
        normalized.assetRef === 'stream-cinema' ||
        normalized.assetRef === 'stream-doc'
        ? { provider: 'private_storage', assetRef: normalized.assetRef }
        : null;
    }
    if (!validateExternalProviderAssetRef(normalized.provider, normalized.assetRef)) {
      return null;
    }
    // Canonicalize provider ref
    if (normalized.provider === 'youtube') {
      const yt = extractYouTubeEmbedTarget(normalized.assetRef);
      return yt ? { provider: 'youtube', assetRef: yt.canonicalRef } : null;
    }
    if (normalized.provider === 'facebook') {
      const fb = extractFacebookVideoUrl(normalized.assetRef);
      return fb ? { provider: 'facebook', assetRef: fb } : null;
    }
    if (normalized.provider === 'x') {
      const xInfo = extractXPostInfo(normalized.assetRef);
      return xInfo ? { provider: 'x', assetRef: xInfo.canonicalUrl } : null;
    }
    if (normalized.provider === 'instagram') {
      const ig = extractInstagramPostInfo(normalized.assetRef);
      return ig ? { provider: 'instagram', assetRef: ig.canonicalUrl } : null;
    }
    return { provider: normalized.provider, assetRef: normalized.assetRef };
  };

  app.post(
    '/api/creator/sync-video-media-batch',
    requireAuth,
    async (req: AuthedRequest, res) => {
      if (!isSqlConfigured()) {
        res.status(503).json({ error: 'SQL database is not configured.' });
        return;
      }
      const uid = req.user!.uid;
      const body = (req.body || {}) as {
        items?: Array<{
          videoId?: unknown;
          creatorId?: unknown;
          provider?: unknown;
          assetRef?: unknown;
          mimeType?: unknown;
        }>;
      };
      const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
      let synced = 0;
      let skipped = 0;
      let failed = 0;

      for (const item of items) {
        if (!isValidSafeId(item.videoId)) {
          skipped += 1;
          continue;
        }
        const ownerId =
          typeof item.creatorId === 'string' && isValidSafeId(item.creatorId)
            ? item.creatorId
            : uid;
        if (ownerId !== uid) {
          skipped += 1;
          continue;
        }
        const resolved = normalizeSyncMediaEntry(item.provider, item.assetRef);
        if (!resolved) {
          skipped += 1;
          continue;
        }
        try {
          await upsertCreatorMediaSql({
            videoId: item.videoId,
            creatorId: ownerId,
            provider: resolved.provider,
            assetRef: resolved.assetRef,
            mimeType: typeof item.mimeType === 'string' ? item.mimeType.slice(0, 60) : undefined,
            updatedAtIso: new Date().toISOString(),
          });
          synced += 1;
        } catch {
          failed += 1;
        }
      }
      res.json({ ok: true, synced, skipped, failed });
    }
  );

  app.post(
    '/api/admin/sync-creator-media',
    requireAdmin,
    async (req: AuthedRequest, res) => {
      if (!isSqlConfigured()) {
        res.status(503).json({ error: 'SQL database is not configured.' });
        return;
      }
      const body = (req.body || {}) as {
        items?: Array<{
          videoId?: unknown;
          creatorId?: unknown;
          provider?: unknown;
          assetRef?: unknown;
          mimeType?: unknown;
        }>;
      };
      const items = Array.isArray(body.items) ? body.items.slice(0, 300) : [];
      let synced = 0;
      let skipped = 0;
      let failed = 0;

      for (const item of items) {
        if (
          !isValidSafeId(item.videoId) ||
          typeof item.creatorId !== 'string' ||
          !isValidSafeId(item.creatorId)
        ) {
          skipped += 1;
          continue;
        }
        const resolved = normalizeSyncMediaEntry(item.provider, item.assetRef);
        if (!resolved) {
          skipped += 1;
          continue;
        }
        try {
          await upsertCreatorMediaSql({
            videoId: item.videoId,
            creatorId: item.creatorId,
            provider: resolved.provider,
            assetRef: resolved.assetRef,
            mimeType: typeof item.mimeType === 'string' ? item.mimeType.slice(0, 60) : undefined,
            updatedAtIso: new Date().toISOString(),
          });
          synced += 1;
        } catch {
          failed += 1;
        }
      }
      res.json({ ok: true, synced, skipped, failed });
    }
  );

  const facebookMp4Cache = new Map<string, { url: string; expiresAtMs: number }>();

  async function resolveFacebookDirectMp4(fbUrl: string): Promise<string | null> {
    const canonical = extractFacebookVideoUrl(fbUrl);
    if (!canonical) return null;

    const cached = facebookMp4Cache.get(canonical);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.url;
    }

    try {
      const pluginUrl = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
        canonical
      )}&show_text=false&autoplay=true`;
      const response = await fetch(pluginUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) return null;
      const html = await response.text();

      for (const key of ['hd_src_no_ratelimit', 'hd_src', 'sd_src']) {
        const marker = `"${key}":"https:`;
        const idx = html.indexOf(marker);
        if (idx === -1) continue;
        const start = html.indexOf('"https:', idx) + 1;
        const end = html.indexOf('"', start);
        if (start <= 0 || end <= start) continue;
        const rawEncoded = html.slice(start, end);
        try {
          const candidateUrl = JSON.parse(`"${rawEncoded}"`) as string;
          const parsed = new URL(candidateUrl);
          const host = parsed.hostname.toLowerCase();
          if (
            parsed.protocol === 'https:' &&
            (host.endsWith('.fbcdn.net') || host.endsWith('.facebook.com'))
          ) {
            facebookMp4Cache.set(canonical, {
              url: candidateUrl,
              expiresAtMs: Date.now() + 10 * 60 * 1000,
            });
            return candidateUrl;
          }
        } catch {
          // Try next quality key
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  app.post('/api/stream/authorize', optionalAuth, async (req: AuthedRequest, res) => {
    const { videoId, category } = req.body as {
      videoId?: unknown;
      category?: unknown;
    };

    if (!isValidSafeId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId.' });
      return;
    }

    const now = Date.now();
    const uid = req.user?.uid ?? 'anonymous';
    const sqlReady = isSqlConfigured();

    let record: ServerEntitlement | null = null;
    let mediaBinding: CreatorMediaBinding | null = null;
    let resolvedVideo = null;
    let videoLifecycleState: Awaited<ReturnType<typeof resolveServerVideoState>>['state'] =
      'unavailable';
    let latestDeletionJob: VideoDeletionJobRecord | null = null;

    try {
      const [ctx, videoState, priorJob] = await Promise.all([
        sqlReady
          ? getStreamAuthContextSql(req.user?.uid, videoId)
          : Promise.resolve({
              entitlement: null,
              mediaBinding: loadLedger().creatorMedia?.[videoId] ?? null,
            }),
        resolveServerVideoState(
          videoId,
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          req.user?.rawIdToken
        ),
        fetchLatestDeletionJob(videoId).catch(() => null),
      ]);
      record = ctx.entitlement;
      mediaBinding = ctx.mediaBinding;
      resolvedVideo = videoState.entry;
      videoLifecycleState = videoState.state;
      latestDeletionJob = priorJob;

      // Auto-resolve from Firestore video_assets for creator/admin & backfill SQL when available
      if (!mediaBinding && req.user?.rawIdToken) {
        const firestoreBinding = await resolveFirestoreVideoAssetForUser(
          videoId,
          req.user.rawIdToken
        );
        if (firestoreBinding) {
          mediaBinding = firestoreBinding;
          if (sqlReady) {
            void upsertCreatorMediaSql({
              videoId: firestoreBinding.videoId,
              creatorId: firestoreBinding.creatorId,
              provider: firestoreBinding.provider,
              assetRef: firestoreBinding.assetRef,
              updatedAtIso: firestoreBinding.updatedAtIso,
            }).catch(() => {});
          }
        }
      }

      // Auto-heal legacy malformed bindings (e.g. cloudflare_stream storing an https:// URL)
      if (mediaBinding) {
        const healed = normalizeMediaSource(mediaBinding.provider, mediaBinding.assetRef);
        if (
          healed.provider !== 'unknown' &&
          (healed.provider !== mediaBinding.provider || healed.assetRef !== mediaBinding.assetRef)
        ) {
          mediaBinding = {
            ...mediaBinding,
            provider: healed.provider,
            assetRef: healed.assetRef,
            updatedAtIso: new Date().toISOString(),
          };
          if (sqlReady) {
            void upsertCreatorMediaSql({
              videoId: mediaBinding.videoId,
              creatorId: mediaBinding.creatorId,
              provider: mediaBinding.provider,
              assetRef: mediaBinding.assetRef,
              mimeType: mediaBinding.mimeType,
              updatedAtIso: mediaBinding.updatedAtIso,
            }).catch(() => {});
          }
        }
      }
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to authorize stream.',
      });
      return;
    }

    const activeDeletionBlock =
      blockedVideoStatuses.get(videoId) === 'deletion_pending' ||
      blockedVideoStatuses.get(videoId) === 'deleted' ||
      Boolean(
        latestDeletionJob &&
          (latestDeletionJob.status === 'pending' ||
            latestDeletionJob.status === 'asset_deleted' ||
            latestDeletionJob.status === 'metadata_deleted' ||
            latestDeletionJob.status === 'completed')
      );

    if (videoLifecycleState === 'deletion_pending' || activeDeletionBlock) {
      res.status(410).json({
        error: 'Video ini telah dihapus atau sedang dalam proses penghapusan permanen.',
        code: 'VIDEO_DELETED_OR_PENDING',
      });
      return;
    }

    if (
      videoLifecycleState === 'archived' ||
      blockedVideoStatuses.get(videoId) === 'archived'
    ) {
      res.status(403).json({
        error: 'Video ini telah diarsipkan dan tidak lagi tersedia untuk pemutaran.',
        code: 'VIDEO_ARCHIVED',
      });
      return;
    }

    if (videoLifecycleState === 'not_found') {
      res.status(404).json({
        error: 'Video tidak ditemukan atau telah dihapus dari katalog.',
        code: 'VIDEO_NOT_FOUND',
      });
      return;
    }

    if (videoLifecycleState === 'unavailable') {
      res.status(403).json({
        error: 'Video ini belum dipublikasikan, telah diarsipkan, atau tidak tersedia.',
        code: 'VIDEO_UNAVAILABLE',
      });
      return;
    }

    if (videoLifecycleState === 'error') {
      res.status(503).json({
        error: 'Gagal memverifikasi status ketersediaan video dari server.',
        code: 'VIDEO_STATUS_CHECK_FAILED',
      });
      return;
    }

    const isCreatorPreview = Boolean(
      req.user?.uid &&
        ((resolvedVideo && resolvedVideo.creatorId === req.user.uid) ||
          (mediaBinding && mediaBinding.creatorId === req.user.uid))
    );

    if (videoLifecycleState !== 'published' && !isCreatorPreview) {
      res.status(403).json({
        error: 'Video ini belum tersedia untuk publik.',
        code: 'VIDEO_NOT_PUBLISHED',
      });
      return;
    }

    const isFreeRelease = Boolean(
      resolvedVideo &&
        resolvedVideo.priceUsd === 0 &&
        resolvedVideo.priceIdr === 0 &&
        resolvedVideo.creditCost === 0
    );
    const hasPaidEntitlement = Boolean(
      record && record.status !== 'revoked' && now < record.expiresAtMs
    );
    const isActive = Boolean(hasPaidEntitlement || isCreatorPreview || isFreeRelease);
    const mode: 'preview' | 'full' = isActive ? 'full' : 'preview';
    const maxSeg = isActive ? FULL_MAX_SEGMENT_INDEX : PREVIEW_MAX_SEGMENT_INDEX;

    const entitlementPayload =
      hasPaidEntitlement && record
        ? {
            status: 'active' as const,
            expiresAt: new Date(record.expiresAtMs).toISOString(),
            remainingDays: Math.max(
              1,
              Math.ceil((record.expiresAtMs - now) / (24 * 60 * 60 * 1000))
            ),
          }
        : isCreatorPreview
        ? {
            status: 'active' as const,
            expiresAt: new Date(now + ACCESS_WINDOW_MS).toISOString(),
            remainingDays: 30,
          }
        : null;

    // Check if this video has an uploaded MP4/WebM/MOV/MKV master file on disk
    if (
      mediaBinding &&
      mediaBinding.provider === 'private_storage' &&
      mediaBinding.assetRef.startsWith('private/uploads/')
    ) {
      const relParts = mediaBinding.assetRef.replace('private/uploads/', '').split('/');
      const resolved =
        relParts.length === 2
          ? safeResolveUploadedAsset(UPLOADS_DIR, relParts[0], relParts[1])
          : null;
      if (resolved && fs.existsSync(resolved)) {
        const [ownerUid, fileName] = relParts;
        const token = signPlaybackToken({
          v: 1,
          uid,
          videoId,
          streamKey: 'uploaded-file',
          mode,
          maxSeg,
          exp: now + (isActive ? 1800_000 : 600_000),
          jti: crypto.randomUUID(),
          fileRef: `${ownerUid}/${fileName}`,
          mimeType: mediaBinding.mimeType || 'video/mp4',
          creatorPreview: isCreatorPreview && videoLifecycleState !== 'published',
        });
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'file',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: `/api/stream/file?token=${encodeURIComponent(token)}`,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
      res.status(404).json({
        error:
          'File video lokal untuk tayangan ini tidak ditemukan di server (atau sudah tidak tersedia setelah restart instance). Unggah ulang video atau gunakan tautan/Cloudflare Stream.',
        code: 'MEDIA_FILE_MISSING',
      });
      return;
    }

    // Check if this video is bound to Cloudflare Stream (Encrypted Adaptive HLS)
    if (
      mediaBinding &&
      mediaBinding.provider === 'cloudflare_stream' &&
      isValidSafeId(mediaBinding.assetRef.trim()) &&
      mediaBinding.assetRef.trim() !== 'stream-cinema' &&
      mediaBinding.assetRef.trim() !== 'stream-doc'
    ) {
      const cfUid = mediaBinding.assetRef.trim();
      const ttlSeconds = isActive ? 3600 : 420;
      const signedToken = signCloudflareStreamToken(cfUid, { ttlSeconds });
      const manifestUrl = buildCloudflareHlsUrl(signedToken || cfUid);

      res.json({
        mode,
        isFree: isFreeRelease,
        streamType: 'hls',
        provider: 'cloudflare_stream',
        signedHls: Boolean(signedToken),
        videoId,
        previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
        resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
        manifestUrl,
        entitlement: entitlementPayload,
        serverTimeIso: new Date(now).toISOString(),
      });
      return;
    }

    // Check if this video is bound to YouTube (Unlisted / Public Embed via IFrame API)
    if (
      mediaBinding &&
      (mediaBinding.provider === 'youtube' ||
        (mediaBinding.provider === 'private_storage' &&
          mediaBinding.assetRef.startsWith('youtube:')))
    ) {
      const ytTarget = extractYouTubeEmbedTarget(mediaBinding.assetRef);
      if (ytTarget) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'youtube',
          provider: 'youtube',
          ...(ytTarget.kind === 'video'
            ? { youtubeVideoId: ytTarget.videoId }
            : { youtubePlaylistId: ytTarget.playlistId }),
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: ytTarget.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    // Check if this video is bound to Facebook (Prefer direct progressive MP4 stream; fallback to Embedded Video Plugin)
    if (
      mediaBinding &&
      (mediaBinding.provider === 'facebook' ||
        (mediaBinding.provider === 'private_storage' &&
          mediaBinding.assetRef.startsWith('facebook:')))
    ) {
      const fbUrl = extractFacebookVideoUrl(mediaBinding.assetRef);
      if (fbUrl) {
        const resumeAt = hasPaidEntitlement && record ? record.resumeSeconds : 0;
        const directMp4Url = await resolveFacebookDirectMp4(fbUrl);
        if (directMp4Url) {
          res.json({
            mode,
            isFree: isFreeRelease,
            streamType: 'direct_video',
            directFormat: 'mp4',
            provider: 'facebook',
            facebookVideoUrl: fbUrl,
            videoId,
            previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
            resumeSeconds: resumeAt,
            manifestUrl: directMp4Url,
            entitlement: entitlementPayload,
            serverTimeIso: new Date(now).toISOString(),
          });
          return;
        }

        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'facebook',
          provider: 'facebook',
          facebookVideoUrl: fbUrl,
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: resumeAt,
          manifestUrl: getFacebookEmbedUrl(fbUrl, {
            autoplay: true,
            startSeconds: resumeAt,
          }),
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    // Check Vimeo (Official Vimeo Player Embed + postMessage API)
    if (
      mediaBinding &&
      (mediaBinding.provider === 'vimeo' ||
        (mediaBinding.provider === 'private_storage' &&
          mediaBinding.assetRef.startsWith('vimeo:')))
    ) {
      const vimeo = extractVimeoVideoRef(mediaBinding.assetRef);
      if (vimeo) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'vimeo',
          provider: 'vimeo',
          vimeoVideoId: vimeo.id,
          vimeoHash: vimeo.hash,
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: vimeo.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    // Check Dailymotion (Official Embed Player API)
    if (
      mediaBinding &&
      (mediaBinding.provider === 'dailymotion' ||
        (mediaBinding.provider === 'private_storage' &&
          mediaBinding.assetRef.startsWith('dailymotion:')))
    ) {
      const dmId = extractDailymotionVideoId(mediaBinding.assetRef);
      if (dmId) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'dailymotion',
          provider: 'dailymotion',
          dailymotionVideoId: dmId,
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: `https://www.dailymotion.com/embed/video/${dmId}?api=postMessage&autoplay=1`,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    // Check Streamable / TikTok
    if (mediaBinding && mediaBinding.provider === 'streamable') {
      const stId = extractStreamableId(mediaBinding.assetRef);
      if (stId) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'streamable',
          provider: 'streamable',
          streamableId: stId,
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: `https://streamable.com/e/${stId}?autoplay=1`,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'tiktok') {
      const tt = extractTikTokVideoInfo(mediaBinding.assetRef);
      if (tt?.videoId) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'tiktok',
          provider: 'tiktok',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: `https://www.tiktok.com/player/v1/${tt.videoId}?autoplay=1&controls=1`,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    // Check X (Twitter) Official Tweet Embed
    if (
      mediaBinding &&
      (mediaBinding.provider === 'x' ||
        (mediaBinding.provider === 'private_storage' && mediaBinding.assetRef.startsWith('x:')))
    ) {
      const xInfo = extractXPostInfo(mediaBinding.assetRef);
      if (xInfo) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'x',
          provider: 'x',
          xPostUrl: xInfo.canonicalUrl,
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: `https://platform.twitter.com/embed/Tweet.html?id=${encodeURIComponent(
            xInfo.statusId
          )}&theme=dark`,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    // Check Instagram Official Post / Reel Embed
    if (
      mediaBinding &&
      (mediaBinding.provider === 'instagram' ||
        (mediaBinding.provider === 'private_storage' &&
          mediaBinding.assetRef.startsWith('instagram:')))
    ) {
      const ig = extractInstagramPostInfo(mediaBinding.assetRef);
      if (ig) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'instagram',
          provider: 'instagram',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: ig.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'google_drive') {
      const gd =
        extractGoogleDriveFileInfo(mediaBinding.assetRef) ||
        extractGoogleDriveFileInfo(`google_drive:${mediaBinding.assetRef}`);
      if (gd) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'google_drive',
          provider: 'google_drive',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: gd.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'archive_org') {
      const ao =
        extractArchiveOrgInfo(mediaBinding.assetRef) ||
        extractArchiveOrgInfo(`archive_org:${mediaBinding.assetRef}`);
      if (ao) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'archive_org',
          provider: 'archive_org',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: ao.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'twitch') {
      const tw = extractTwitchRef(mediaBinding.assetRef);
      if (tw) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'twitch',
          provider: 'twitch',
          twitchRef: tw.canonicalRef,
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: tw.canonicalUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'rumble') {
      const rb = extractRumbleInfo(mediaBinding.assetRef);
      if (rb) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'rumble',
          provider: 'rumble',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: rb.embedUrl || rb.canonicalUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'odysee') {
      const od = extractOdyseeInfo(mediaBinding.assetRef);
      if (od) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'odysee',
          provider: 'odysee',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: od.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'loom') {
      const lm =
        extractLoomInfo(mediaBinding.assetRef) ||
        extractLoomInfo(`loom:${mediaBinding.assetRef}`);
      if (lm) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'loom',
          provider: 'loom',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: lm.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'bilibili') {
      const bb = extractBilibiliInfo(mediaBinding.assetRef);
      if (bb) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'bilibili',
          provider: 'bilibili',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: bb.embedUrl,
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    if (mediaBinding && mediaBinding.provider === 'html_embed') {
      const cleanHtml = mediaBinding.assetRef.startsWith('html:')
        ? mediaBinding.assetRef.slice('html:'.length).trim()
        : mediaBinding.assetRef.trim();
      const guard = parseStrictHttpsUrl(cleanHtml, { allowBareHostname: false });
      if (guard.ok) {
        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'html_embed',
          provider: 'html_embed',
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: guard.url.toString(),
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    // Check Direct HTTPS Video / HLS (.m3u8) / MPEG-DASH (.mpd)
    if (
      mediaBinding &&
      (mediaBinding.provider === 'direct_video' ||
        (mediaBinding.provider === 'private_storage' &&
          mediaBinding.assetRef.startsWith('direct:')))
    ) {
      const cleanDirect = mediaBinding.assetRef.startsWith('direct:')
        ? mediaBinding.assetRef.slice('direct:'.length).trim()
        : mediaBinding.assetRef.trim();
      const guard = parseStrictHttpsUrl(cleanDirect, { allowBareHostname: false });
      if (guard.ok) {
        const mimeLower = (mediaBinding.mimeType || '').toLowerCase();
        const inferredFormat: DirectStreamFormat =
          mimeLower.includes('mpegurl') || mimeLower.includes('hls')
            ? 'hls'
            : mimeLower.includes('dash')
            ? 'dash'
            : inferDirectFormatFromUrl(guard.url) ?? 'mp4';

        res.json({
          mode,
          isFree: isFreeRelease,
          streamType: 'direct_video',
          provider: 'direct_video',
          directFormat: inferredFormat,
          videoId,
          previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
          resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
          manifestUrl: guard.url.toString(),
          entitlement: entitlementPayload,
          serverTimeIso: new Date(now).toISOString(),
        });
        return;
      }
    }

    const mappedPreset =
      mediaBinding?.assetRef === 'stream-doc'
        ? 'stream-doc'
        : mediaBinding?.assetRef === 'stream-cinema'
        ? 'stream-cinema'
        : null;
    const streamKey =
      mappedPreset ??
      pickStreamKey(videoId, typeof category === 'string' ? category : undefined);

    const hlsPlaylistPath = safeResolveMediaFile(streamKey, '720p', 'index.m3u8');
    if (!hlsPlaylistPath || !fs.existsSync(hlsPlaylistPath)) {
      res.status(404).json({
        error: mediaBinding
          ? `Sumber video (${mediaBinding.provider}) untuk tayangan ini tidak valid atau belum siap diputar.`
          : 'Sumber media video ini belum tersinkronisasi ke database pemutaran. Kreator atau Admin perlu membuka Studio / Admin Console untuk menyinkronkan aset video.',
        code: mediaBinding ? 'MEDIA_SOURCE_INVALID' : 'MEDIA_SOURCE_NOT_LINKED',
      });
      return;
    }

    const token = signPlaybackToken({
      v: 1,
      uid,
      videoId,
      streamKey,
      mode,
      maxSeg,
      exp: now + (isActive ? 1800_000 : 600_000),
      jti: crypto.randomUUID(),
      creatorPreview: isCreatorPreview && videoLifecycleState !== 'published',
    });

    res.json({
      mode,
      isFree: isFreeRelease,
      streamType: 'hls',
      videoId,
      previewLimitSeconds: PREVIEW_LIMIT_SECONDS,
      resumeSeconds: hasPaidEntitlement && record ? record.resumeSeconds : 0,
      manifestUrl: `/api/stream/master.m3u8?token=${encodeURIComponent(token)}`,
      entitlement: entitlementPayload,
      serverTimeIso: new Date(now).toISOString(),
    });
  });

  app.get('/api/stream/file', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const payload = verifyPlaybackToken(token);
    if (!payload || payload.streamKey !== 'uploaded-file' || !payload.fileRef) {
      res.status(403).json({ error: 'Invalid or expired file playback token.' });
      return;
    }

    if (await isPlaybackBlockedForToken(payload)) {
      res.status(403).json({ error: 'This release is archived or no longer available.' });
      return;
    }

    const parts = payload.fileRef.split('/');
    if (parts.length !== 2) {
      res.status(400).json({ error: 'Invalid media reference.' });
      return;
    }
    const targetFile = safeResolveUploadedAsset(UPLOADS_DIR, parts[0], parts[1]);
    if (!targetFile || !fs.existsSync(targetFile)) {
      res.status(404).json({ error: 'Uploaded media file not found.' });
      return;
    }

    const stat = fs.statSync(targetFile);
    const total = stat.size;
    const ext = path.extname(parts[1]).toLowerCase();
    const contentType =
      ALLOWED_VIDEO_EXTENSIONS[ext]?.mime || payload.mimeType || 'video/mp4';

    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');

    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(total - 1, Number(match[2])) : Math.min(total - 1, start + 2 * 1024 * 1024 - 1);
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      res.setHeader('Content-Type', contentType);
      const stream = fs.createReadStream(targetFile, { start, end });
      stream.pipe(res);
      res.on('close', () => stream.destroy());
      return;
    }

    res.setHeader('Content-Length', String(total));
    res.setHeader('Content-Type', contentType);
    const stream = fs.createReadStream(targetFile);
    stream.pipe(res);
    res.on('close', () => stream.destroy());
  });

  app.post(
    '/api/materials/extract-link',
    optionalAuth,
    rateLimitMaterialExtract,
    async (req: AuthedRequest, res) => {
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!rawUrl || rawUrl.length > 2048) {
        res.status(400).json({
          ok: false,
          provider: 'unknown',
          platformLabel: 'URL',
          title: 'Tautan tidak valid',
          canonicalUrl: '',
          variants: [],
          errorCode: 'INVALID_OR_UNSAFE_URL',
          messageId: 'Masukkan tautan video HTTPS yang valid (maksimal 2048 karakter).',
          messageEn: 'Enter a valid HTTPS video URL (max 2048 characters).',
        });
        return;
      }

      try {
        const outcome: MediaExtractionOutcome = await extractDownloadableMediaFromUrl(rawUrl);
        if (
          !outcome.ok &&
          (outcome.errorCode === 'INVALID_OR_UNSAFE_URL' ||
            outcome.errorCode === 'URL_VALIDATION_FAILED' ||
            outcome.errorCode === 'PRIVATE_NETWORK_BLOCKED' ||
            outcome.errorCode === 'EMPTY_URL')
        ) {
          res.status(400).json({
            ...outcome,
            variants: [],
          });
          return;
        }

        const signedVariants = mapVariantsWithSignedDownloads(
          outcome.variants,
          outcome.title || 'deloken-material'
        );

        res.json({
          ...outcome,
          ok: outcome.ok && signedVariants.length > 0,
          variants: signedVariants,
        });
      } catch (err) {
        res.status(502).json({
          ok: false,
          provider: 'unknown',
          platformLabel: 'Ekstraktor',
          title: 'Gagal memproses tautan',
          canonicalUrl: rawUrl,
          variants: [],
          errorCode: 'EXTRACTION_FAILED',
          messageId:
            err instanceof Error
              ? err.message
              : 'Gagal mengekstrak media dari tautan eksternal.',
          messageEn:
            err instanceof Error
              ? err.message
              : 'Failed to extract media from the provided URL.',
        });
      }
    }
  );

  app.post('/api/materials/resolve-registered', optionalAuth, async (req: AuthedRequest, res) => {
    const videoId = req.body?.videoId;
    if (!isValidSafeId(videoId)) {
      res.status(400).json({
        ok: false,
        error: 'ID video tidak valid.',
        messageId: 'ID video tidak valid.',
        messageEn: 'Invalid video ID.',
      });
      return;
    }

    const sqlReady = isSqlConfigured();
    const now = Date.now();
    let record: ServerEntitlement | null = null;
    let mediaBinding: CreatorMediaBinding | null = null;
    let resolvedVideo: Awaited<ReturnType<typeof resolveServerVideoEntry>> = null;
    let videoLifecycleState: Awaited<ReturnType<typeof resolveServerVideoState>>['state'] =
      'unavailable';
    let latestDeletionJob: VideoDeletionJobRecord | null = null;

    try {
      const [ctx, videoState, priorJob] = await Promise.all([
        sqlReady
          ? getStreamAuthContextSql(req.user?.uid, videoId)
          : Promise.resolve({
              entitlement: null,
              mediaBinding: loadLedger().creatorMedia?.[videoId] ?? null,
            }),
        resolveServerVideoState(
          videoId,
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          req.user?.rawIdToken
        ),
        fetchLatestDeletionJob(videoId).catch(() => null),
      ]);
      record = ctx.entitlement;
      mediaBinding = ctx.mediaBinding;
      resolvedVideo = videoState.entry;
      videoLifecycleState = videoState.state;
      latestDeletionJob = priorJob;

      if (!mediaBinding && req.user?.rawIdToken) {
        const firestoreBinding = await resolveFirestoreVideoAssetForUser(
          videoId,
          req.user.rawIdToken
        );
        if (firestoreBinding) {
          mediaBinding = firestoreBinding;
          if (sqlReady) {
            void upsertCreatorMediaSql({
              videoId: firestoreBinding.videoId,
              creatorId: firestoreBinding.creatorId,
              provider: firestoreBinding.provider,
              assetRef: firestoreBinding.assetRef,
              updatedAtIso: firestoreBinding.updatedAtIso,
            }).catch(() => {});
          }
        }
      }

      if (mediaBinding) {
        const healed = normalizeMediaSource(mediaBinding.provider, mediaBinding.assetRef);
        if (
          healed.provider !== 'unknown' &&
          (healed.provider !== mediaBinding.provider || healed.assetRef !== mediaBinding.assetRef)
        ) {
          mediaBinding = {
            ...mediaBinding,
            provider: healed.provider,
            assetRef: healed.assetRef,
            updatedAtIso: new Date().toISOString(),
          };
        }
      }
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Gagal memeriksa data video.',
      });
      return;
    }

    const activeDeletionBlock =
      blockedVideoStatuses.get(videoId) === 'deletion_pending' ||
      blockedVideoStatuses.get(videoId) === 'deleted' ||
      Boolean(
        latestDeletionJob &&
          (latestDeletionJob.status === 'pending' ||
            latestDeletionJob.status === 'asset_deleted' ||
            latestDeletionJob.status === 'metadata_deleted' ||
            latestDeletionJob.status === 'completed')
      );

    if (videoLifecycleState === 'deletion_pending' || activeDeletionBlock) {
      res.status(410).json({
        ok: false,
        errorCode: 'VIDEO_DELETED_OR_PENDING',
        messageId: 'Video ini telah dihapus atau sedang dalam proses penghapusan.',
        messageEn: 'This video has been deleted or is pending deletion.',
      });
      return;
    }

    if (
      videoLifecycleState === 'archived' ||
      blockedVideoStatuses.get(videoId) === 'archived'
    ) {
      res.status(403).json({
        ok: false,
        errorCode: 'VIDEO_ARCHIVED',
        messageId: 'Video ini telah diarsipkan dan tidak lagi tersedia.',
        messageEn: 'This video has been archived and is no longer available.',
      });
      return;
    }

    if (videoLifecycleState === 'not_found') {
      res.status(404).json({
        ok: false,
        errorCode: 'VIDEO_NOT_FOUND',
        messageId: 'Video tidak ditemukan dalam katalog.',
        messageEn: 'Video not found in catalog.',
      });
      return;
    }

    if (videoLifecycleState === 'unavailable') {
      res.status(403).json({
        ok: false,
        errorCode: 'VIDEO_UNAVAILABLE',
        messageId: 'Video ini belum dipublikasikan atau tidak tersedia.',
        messageEn: 'This video is not published or unavailable.',
      });
      return;
    }

    const isCreatorOwner = Boolean(
      req.user?.uid &&
        ((resolvedVideo && resolvedVideo.creatorId === req.user.uid) ||
          (mediaBinding && mediaBinding.creatorId === req.user.uid))
    );
    const isAdminViewer = req.user ? await isServerAdmin(req.user) : false;

    if (videoLifecycleState !== 'published' && !isCreatorOwner && !isAdminViewer) {
      res.status(403).json({
        ok: false,
        errorCode: 'VIDEO_NOT_PUBLISHED',
        messageId: 'Video ini belum dipublikasikan untuk umum.',
        messageEn: 'This video is not publicly available.',
      });
      return;
    }

    const isFreeRelease = Boolean(
      resolvedVideo &&
        resolvedVideo.priceUsd === 0 &&
        resolvedVideo.priceIdr === 0 &&
        resolvedVideo.creditCost === 0
    );
    const hasPaidEntitlement = Boolean(
      record && record.status !== 'revoked' && now < record.expiresAtMs
    );

    const videoTitle = resolvedVideo?.title || videoId;
    const creatorPreviewFlag = !isCreatorOwner ? false : videoLifecycleState !== 'published';

    if (!isFreeRelease && !hasPaidEntitlement && !isCreatorOwner && !isAdminViewer) {
      res.json({
        ok: false,
        requiresUnlock: true,
        videoId,
        provider: mediaBinding?.provider || 'unknown',
        platformLabel: 'DELOKEN',
        title: videoTitle,
        canonicalUrl: '',
        variants: [],
        errorCode: 'ENTITLEMENT_REQUIRED',
        messageId:
          'Tayangan berbayar ini perlu dibuka aksesnya terlebih dahulu sebelum bahan videonya dapat diunduh ke perangkat.',
        messageEn:
          'This paid release must be unlocked before its video file can be downloaded to your device.',
      });
      return;
    }

    if (!mediaBinding) {
      res.json({
        ok: false,
        requiresUnlock: false,
        videoId,
        provider: 'unknown',
        platformLabel: 'DELOKEN',
        title: videoTitle,
        canonicalUrl: '',
        variants: [],
        errorCode: 'MEDIA_SOURCE_NOT_LINKED',
        messageId:
          'Sumber berkas video untuk tayangan ini belum disinkronkan di server pemutaran.',
        messageEn: 'Video source file for this release is not yet linked on the media server.',
      });
      return;
    }

    // 1. Uploaded local file on server storage
    if (
      mediaBinding.provider === 'private_storage' &&
      mediaBinding.assetRef.startsWith('private/uploads/')
    ) {
      const relParts = mediaBinding.assetRef.replace('private/uploads/', '').split('/');
      const targetFile =
        relParts.length === 2
          ? safeResolveUploadedAsset(UPLOADS_DIR, relParts[0], relParts[1])
          : null;
      if (targetFile && fs.existsSync(targetFile)) {
        const stat = fs.statSync(targetFile);
        const ext = path.extname(relParts[1]).toLowerCase();
        const spec = ALLOWED_VIDEO_EXTENSIONS[ext];
        const fmt = (ext.replace(/^\./, '') || 'mp4') as ExtractedDownloadVariant['format'];
        const variants = mapVariantsWithSignedDownloads(
          [
            {
              id: 'deloken-local',
              label: `Berkas Asli DELOKEN (${fmt.toUpperCase()})`,
              quality: 'Original',
              format:
                fmt === 'mp4' || fmt === 'webm' || fmt === 'mov' || fmt === 'm4v' || fmt === 'mkv'
                  ? fmt
                  : 'mp4',
              mimeType: spec?.mime || mediaBinding.mimeType || 'video/mp4',
              localFileRef: `${relParts[0]}/${relParts[1]}`,
              sizeBytes: stat.size,
              recommended: true,
            },
          ],
          videoTitle,
          { videoId, creatorPreview: creatorPreviewFlag }
        );
        res.json({
          ok: true,
          requiresUnlock: false,
          videoId,
          provider: 'private_storage',
          platformLabel: 'DELOKEN Server',
          title: videoTitle,
          canonicalUrl: '',
          variants,
          messageId: 'File video DELOKEN siap diunduh ke perangkat.',
          messageEn: 'DELOKEN video file ready to save to your device.',
        });
        return;
      }

      res.json({
        ok: false,
        requiresUnlock: false,
        videoId,
        provider: 'private_storage',
        platformLabel: 'DELOKEN Server',
        title: videoTitle,
        canonicalUrl: '',
        variants: [],
        errorCode: 'MEDIA_FILE_MISSING',
        messageId:
          'File video lokal untuk tayangan ini tidak ditemukan di penyimpanan server instance.',
        messageEn: 'Local video file for this release was not found on server storage.',
      });
      return;
    }

    // 2. Cloudflare Stream asset -> fetch/enable MP4 download URL
    if (
      mediaBinding.provider === 'cloudflare_stream' &&
      isValidSafeId(mediaBinding.assetRef.trim()) &&
      mediaBinding.assetRef.trim() !== 'stream-cinema' &&
      mediaBinding.assetRef.trim() !== 'stream-doc'
    ) {
      const cfUid = mediaBinding.assetRef.trim();
      const cfDownload = await getOrEnableCloudflareDownload(cfUid);
      if (cfDownload?.url) {
        const variants = mapVariantsWithSignedDownloads(
          [
            {
              id: 'cf-mp4',
              label: 'Cloudflare Stream MP4',
              quality: 'HD MP4',
              format: 'mp4',
              mimeType: 'video/mp4',
              directUrl: cfDownload.url,
              recommended: true,
            },
          ],
          videoTitle,
          { videoId, creatorPreview: creatorPreviewFlag }
        );
        res.json({
          ok: variants.length > 0,
          requiresUnlock: false,
          videoId,
          provider: 'cloudflare_stream',
          platformLabel: 'Cloudflare Stream',
          title: videoTitle,
          canonicalUrl: '',
          variants,
          messageId: 'File MP4 dari Cloudflare Stream siap diunduh.',
          messageEn: 'MP4 file from Cloudflare Stream is ready to download.',
        });
        return;
      }

      const isProcessing = cfDownload?.status === 'inprogress';
      res.json({
        ok: false,
        requiresUnlock: false,
        processing: isProcessing,
        videoId,
        provider: 'cloudflare_stream',
        platformLabel: 'Cloudflare Stream',
        title: videoTitle,
        canonicalUrl: '',
        variants: [],
        errorCode: 'CLOUDFLARE_DOWNLOAD_NOT_READY',
        messageId: isProcessing
          ? `Cloudflare sedang menyiapkan file MP4 (${cfDownload?.percentComplete ?? 0}%). Tunggu beberapa detik lalu klik Siapkan Unduhan lagi.`
          : 'Unduhan MP4 Cloudflare Stream belum aktif atau akun Cloudflare belum dikonfigurasi.',
        messageEn: isProcessing
          ? `Cloudflare is generating the MP4 file (${cfDownload?.percentComplete ?? 0}%). Retry in a few seconds.`
          : 'Cloudflare Stream MP4 download is unavailable.',
      });
      return;
    }

    // 3. Preset HLS samples (`stream-cinema`, `stream-doc`) don't have single MP4 files
    if (
      mediaBinding.assetRef.trim() === 'stream-cinema' ||
      mediaBinding.assetRef.trim() === 'stream-doc'
    ) {
      res.json({
        ok: false,
        requiresUnlock: false,
        videoId,
        provider: mediaBinding.provider,
        platformLabel: 'DELOKEN HLS Demo',
        title: videoTitle,
        canonicalUrl: '',
        variants: [],
        errorCode: 'HLS_DEMO_ONLY',
        messageId:
          'Tayangan ini memakai stream pratinjau HLS bawaan tanpa file MP4 tunggal. Gunakan menu Ekstrak dari Link untuk mengunduh dari tautan video eksternal.',
        messageEn:
          'This demo release uses segmented HLS preview without a standalone MP4 file. Use Extract from Link for external video URLs.',
      });
      return;
    }

    // 4. External video source bound by creator (FB, IG, X, TikTok, Streamable, Vimeo, Drive, Archive, YouTube, Direct MP4)
    const canonicalSourceUrl = buildCanonicalUrlForBinding(mediaBinding);
    if (!canonicalSourceUrl) {
      res.json({
        ok: false,
        requiresUnlock: false,
        videoId,
        provider: mediaBinding.provider,
        platformLabel: mediaBinding.provider,
        title: videoTitle,
        canonicalUrl: '',
        variants: [],
        errorCode: 'UNSUPPORTED_REGISTERED_SOURCE',
        messageId: `Sumber video (${mediaBinding.provider}) belum mendukung unduhan file MP4 langsung.`,
        messageEn: `Source provider (${mediaBinding.provider}) does not expose a direct downloadable video file.`,
      });
      return;
    }

    const extracted = await extractDownloadableMediaFromUrl(canonicalSourceUrl);
    const signedVariants = mapVariantsWithSignedDownloads(extracted.variants, videoTitle, {
      videoId,
      creatorPreview: creatorPreviewFlag,
    });

    res.json({
      ...extracted,
      ok: extracted.ok && signedVariants.length > 0,
      requiresUnlock: false,
      videoId,
      title: videoTitle || extracted.title,
      variants: signedVariants,
    });
  });

  app.get('/api/materials/download', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const payload = verifyMaterialDownloadToken(token);
    if (!payload) {
      res.status(403).json({ error: 'Token unduhan tidak valid atau sudah kedaluwarsa.' });
      return;
    }

    if (payload.videoId) {
      const blocked = await isPlaybackBlockedForToken({
        v: 1,
        uid: 'material-download',
        videoId: payload.videoId,
        streamKey: 'uploaded-file',
        mode: 'full',
        maxSeg: FULL_MAX_SEGMENT_INDEX,
        exp: payload.exp,
        jti: payload.jti,
        creatorPreview: payload.creatorPreview,
      });
      if (blocked) {
        res.status(403).json({ error: 'Video ini sudah diarsipkan atau dihapus.' });
        return;
      }
    }

    const safeFilename = sanitizeDownloadFilename(
      payload.filename.replace(/\.[^/.]+$/, ''),
      path.extname(payload.filename).replace(/^\./, '') || 'mp4'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    if (payload.kind === 'local_file') {
      const parts = payload.target.split('/');
      if (parts.length !== 2) {
        res.status(400).json({ error: 'Referensi berkas lokal tidak valid.' });
        return;
      }
      const targetFile = safeResolveUploadedAsset(UPLOADS_DIR, parts[0], parts[1]);
      if (!targetFile || !fs.existsSync(targetFile)) {
        res.status(404).json({ error: 'Berkas video lokal tidak ditemukan.' });
        return;
      }

      const stat = fs.statSync(targetFile);
      const total = stat.size;
      const ext = path.extname(parts[1]).toLowerCase();
      const contentType = ALLOWED_VIDEO_EXTENSIONS[ext]?.mime || payload.mimeType || 'video/mp4';
      res.setHeader('Accept-Ranges', 'bytes');

      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (!match) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        const start = Number(match[1]);
        const end = match[2]
          ? Math.min(total - 1, Number(match[2]))
          : Math.min(total - 1, start + 2 * 1024 * 1024 - 1);
        if (start >= total || start > end) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        res.setHeader('Content-Type', contentType);
        const stream = fs.createReadStream(targetFile, { start, end });
        stream.pipe(res);
        res.on('close', () => stream.destroy());
        return;
      }

      res.setHeader('Content-Length', String(total));
      res.setHeader('Content-Type', contentType);
      const stream = fs.createReadStream(targetFile);
      stream.pipe(res);
      res.on('close', () => stream.destroy());
      return;
    }

    const urlGuard = parseStrictHttpsUrl(payload.target, {
      allowBareHostname: false,
      allowLocalHttp: false,
    });
    if (!urlGuard.ok) {
      res.status(400).json({ error: 'Target unduhan eksternal tidak valid.' });
      return;
    }

    const incomingRange =
      typeof req.headers.range === 'string' && /^bytes=\d+-\d*$/.test(req.headers.range)
        ? req.headers.range
        : undefined;

    const targetHostname = urlGuard.url.hostname.toLowerCase();
    let cdnReferer: string | undefined;
    if (targetHostname.endsWith('.fbcdn.net') || targetHostname.endsWith('.facebook.com')) {
      cdnReferer = 'https://www.facebook.com/';
    } else if (targetHostname.endsWith('.cdninstagram.com') || targetHostname.endsWith('.instagram.com')) {
      cdnReferer = 'https://www.instagram.com/';
    } else if (
      targetHostname.endsWith('.tiktokcdn.com') ||
      targetHostname.endsWith('.tiktokcdn-us.com') ||
      targetHostname.endsWith('.tiktokv.com') ||
      targetHostname.endsWith('.ibytedtos.com') ||
      targetHostname.endsWith('.muscdn.com') ||
      targetHostname.endsWith('.tikwm.com')
    ) {
      cdnReferer = 'https://www.tiktok.com/';
    } else if (targetHostname.endsWith('.twimg.com')) {
      cdnReferer = 'https://x.com/';
    } else if (targetHostname.endsWith('.vimeocdn.com') || targetHostname.endsWith('.vimeo.com')) {
      cdnReferer = 'https://vimeo.com/';
    }

    try {
      const { response: upstream } = await safePublicFetch(urlGuard.url.toString(), {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'video/*,application/octet-stream;q=0.9,*/*;q=0.5',
          ...(cdnReferer ? { Referer: cdnReferer } : {}),
          ...(incomingRange ? { Range: incomingRange } : {}),
        },
        timeoutMs: 25000,
        maxRedirectHops: 4,
      });

      const upstreamType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (!upstream.ok || !upstream.body || upstreamType.startsWith('text/html')) {
        await upstream.body?.cancel().catch(() => {});
        res.status(502).json({
          error:
            'Gagal mengunduh file video dari sumber eksternal (tautan CDN mungkin sudah kedaluwarsa, silakan ekstrak ulang).',
        });
        return;
      }

      const contentType =
        upstreamType.split(';')[0].trim() || payload.mimeType || 'video/mp4';
      const contentLength = upstream.headers.get('content-length');
      const contentRange = upstream.headers.get('content-range');
      const acceptRanges = upstream.headers.get('accept-ranges');
      const numericLength =
        contentLength && /^\d+$/.test(contentLength) ? Number(contentLength) : null;

      // If client asked for a chunked Range (for Vercel's 4.5MB limit) and upstream ignored Range with a >3.8MB 200 OK body,
      // abort before exceeding serverless payload caps so frontend can fall back cleanly to direct CDN download.
      if (
        incomingRange &&
        upstream.status !== 206 &&
        (numericLength === null || numericLength > 3_800_000)
      ) {
        await upstream.body.cancel().catch(() => {});
        res.status(422).json({
          code: 'UPSTREAM_NO_RANGE_TOO_LARGE',
          error:
            'Server sumber video HD tidak mendukung potongan bertahap. Gunakan tautan unduhan langsung CDN.',
        });
        return;
      }

      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', contentType);
      if (contentLength && /^\d+$/.test(contentLength)) {
        res.setHeader('Content-Length', contentLength);
      }
      if (contentRange) {
        res.setHeader('Content-Range', contentRange);
      }
      if (acceptRanges) {
        res.setHeader('Accept-Ranges', acceptRanges);
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as NodeWebReadableStream<Uint8Array>
      );
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else {
          res.destroy();
        }
      });
      res.on('close', () => {
        nodeStream.destroy();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({
          error: 'Koneksi ke server video sumber terputus atau timeout saat mengunduh.',
        });
      }
    }
  });

  app.get('/api/stream/master.m3u8', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const payload = verifyPlaybackToken(token);
    if (!payload) {
      res.status(403).json({ error: 'Invalid or expired playback token.' });
      return;
    }

    if (await isPlaybackBlockedForToken(payload)) {
      res.status(403).json({ error: 'This release is archived or no longer available.' });
      return;
    }

    const encodedToken = encodeURIComponent(token);
    const masterPlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-STREAM-INF:BANDWIDTH=980000,RESOLUTION=1280x720,NAME="720p"',
      `/api/stream/variant.m3u8?token=${encodedToken}&quality=720p`,
      '#EXT-X-STREAM-INF:BANDWIDTH=510000,RESOLUTION=854x480,NAME="480p"',
      `/api/stream/variant.m3u8?token=${encodedToken}&quality=480p`,
      '',
    ].join('\n');

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(masterPlaylist);
  });

  app.get('/api/stream/variant.m3u8', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const quality = typeof req.query.quality === 'string' ? req.query.quality : '720p';
    const payload = verifyPlaybackToken(token);
    if (!payload) {
      res.status(403).json({ error: 'Invalid or expired playback token.' });
      return;
    }
    if (blockedVideoStatuses.has(payload.videoId)) {
      res.status(403).json({ error: 'This release is archived or no longer available.' });
      return;
    }

    const playlistFile = safeResolveMediaFile(payload.streamKey, quality, 'index.m3u8');
    if (!playlistFile || !fs.existsSync(playlistFile)) {
      res.status(404).json({ error: 'Stream playlist unavailable.' });
      return;
    }

    const rawLines = fs.readFileSync(playlistFile, 'utf-8').split('\n');
    const outputLines: string[] = [];
    const encodedToken = encodeURIComponent(token);
    let pendingExtInf: string | null = null;

    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('#EXTINF:')) {
        pendingExtInf = trimmed;
        continue;
      }

      if (/^seg_(\d+)\.ts$/.test(trimmed)) {
        const match = /^seg_(\d+)\.ts$/.exec(trimmed);
        const segIndex = match ? Number(match[1]) : 9999;
        if (segIndex <= payload.maxSeg) {
          if (pendingExtInf) outputLines.push(pendingExtInf);
          outputLines.push(
            `/api/stream/segment/${segIndex}?token=${encodedToken}&quality=${encodeURIComponent(
              quality
            )}`
          );
        }
        pendingExtInf = null;
        continue;
      }

      if (trimmed === '#EXT-X-ENDLIST') {
        continue;
      }

      outputLines.push(trimmed);
    }

    outputLines.push('#EXT-X-ENDLIST', '');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(outputLines.join('\n'));
  });

  app.get('/api/stream/segment/:index', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const quality = typeof req.query.quality === 'string' ? req.query.quality : '720p';
    const payload = verifyPlaybackToken(token);
    if (!payload) {
      res.status(403).json({ error: 'Invalid or expired playback token.' });
      return;
    }
    if (blockedVideoStatuses.has(payload.videoId)) {
      res.status(403).json({ error: 'This release is archived or no longer available.' });
      return;
    }

    const rawIndex = req.params.index;
    if (!/^\d{1,4}$/.test(rawIndex)) {
      res.status(400).json({ error: 'Invalid segment index.' });
      return;
    }
    const segIndex = Number(rawIndex);

    if (segIndex > payload.maxSeg) {
      res.status(402).json({
        error: 'PREVIEW_LIMIT_REACHED',
        message:
          'Five-minute free preview reached. Unlock 30-day access to continue playback.',
      });
      return;
    }

    const padded = String(segIndex).padStart(3, '0');
    const segFile = safeResolveMediaFile(payload.streamKey, quality, `seg_${padded}.ts`);
    if (!segFile || !fs.existsSync(segFile)) {
      res.status(404).json({ error: 'Segment not found.' });
      return;
    }

    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'private, no-store');
    const stream = fs.createReadStream(segFile);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream media segment.' });
      } else {
        res.end();
      }
    });
    res.on('close', () => {
      stream.destroy();
    });
    stream.pipe(res);
  });

  app.get('/api/entitlements/me', requireAuth, async (req: AuthedRequest, res) => {
    if (!isSqlConfigured()) {
      res.json({ entitlements: [], serverTimeIso: new Date().toISOString() });
      return;
    }
    const uid = req.user!.uid;
    const now = Date.now();
    try {
      const entList = await getUserEntitlementsSql(uid);
      const items = entList.map((ent) => {
        const isRevoked = ent.status === 'revoked';
        const isExpired = isRevoked || now >= ent.expiresAtMs;
        return {
          id: ent.id,
          userId: ent.userId,
          videoId: ent.videoId,
          videoTitle: ent.videoTitle,
          thumbnailUrl: ent.thumbnailUrl,
          status: isRevoked ? 'revoked' : isExpired ? 'expired' : 'active',
          resumeSeconds: ent.resumeSeconds,
          expiresAt: new Date(ent.expiresAtMs).toISOString(),
          createdAt: new Date(ent.grantedAtMs).toISOString(),
          remainingDays: isExpired
            ? 0
            : Math.max(1, Math.ceil((ent.expiresAtMs - now) / (24 * 60 * 60 * 1000))),
        };
      });

      res.json({ entitlements: items, serverTimeIso: new Date(now).toISOString() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to load entitlements.',
      });
    }
  });

  app.post('/api/playback/progress', requireAuth, async (req: AuthedRequest, res) => {
    const { videoId, positionSeconds } = req.body as {
      videoId?: unknown;
      positionSeconds?: unknown;
    };
    if (!isValidSafeId(videoId) || typeof positionSeconds !== 'number') {
      res.status(400).json({ error: 'Invalid videoId or positionSeconds.' });
      return;
    }

    try {
      const videoState = await resolveServerVideoState(
        videoId,
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId,
        req.user?.rawIdToken
      );
      if (
        blockedVideoStatuses.has(videoId) ||
        videoState.state === 'archived' ||
        videoState.state === 'deletion_pending' ||
        videoState.state === 'not_found' ||
        videoState.state === 'unavailable'
      ) {
        res.status(403).json({ error: 'Release is archived or unavailable.' });
        return;
      }

      const result = await updatePlaybackProgressSql(
        req.user!.uid,
        videoId,
        positionSeconds
      );
      if (!result.ok) {
        res.status(403).json({ error: 'No active entitlement for this release.' });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to update progress.',
      });
    }
  });

  app.get('/api/videos/metrics', async (_req, res) => {
    try {
      if (isSqlConfigured()) {
        res.json(await getPublicMetricsSnapshotSql());
        return;
      }
      res.json(getPublicMetricsSnapshot());
    } catch {
      res.json({ videoViews: {}, creatorFollowers: {} });
    }
  });

  app.post('/api/videos/:videoId/view', optionalAuth, async (req: AuthedRequest, res) => {
    const { videoId } = req.params;
    if (!isValidSafeId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId.' });
      return;
    }
    try {
      const videoState = await resolveServerVideoState(
        videoId,
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId,
        req.user?.rawIdToken
      );
      if (
        blockedVideoStatuses.has(videoId) ||
        videoState.state === 'archived' ||
        videoState.state === 'deletion_pending' ||
        videoState.state === 'not_found'
      ) {
        res.status(404).json({ error: 'Video unavailable.' });
        return;
      }
      const viewerKey =
        req.user?.uid ||
        String(req.headers['x-forwarded-for'] || req.ip || 'guest')
          .split(',')[0]
          .trim()
          .slice(0, 64);
      const result = isSqlConfigured()
        ? await recordVideoViewOnceSql(viewerKey, videoId)
        : await recordVideoViewOnce(viewerKey, videoId);
      res.json({ videoId, ...result });
    } catch {
      res.status(500).json({ error: 'Failed to record view.' });
    }
  });

  app.post(
    '/api/creators/:creatorId/follow-sync',
    requireAuth,
    async (req: AuthedRequest, res) => {
      const { creatorId } = req.params;
      const { following } = req.body as { following?: unknown };
      if (!isValidSafeId(creatorId) || typeof following !== 'boolean') {
        res.status(400).json({ error: 'Invalid creatorId or following boolean.' });
        return;
      }
      try {
        const followerCount = isSqlConfigured()
          ? await syncCreatorFollowSql(req.user!.uid, creatorId, following)
          : await syncCreatorFollowServer(req.user!.uid, creatorId, following);
        res.json({ creatorId, following, followerCount });
      } catch {
        res.status(500).json({ error: 'Failed to sync creator follow count.' });
      }
    }
  );

  app.post(
    '/api/entitlements/activate-phase3-pass',
    requireAuth,
    async (req: AuthedRequest, res) => {
      if (IS_PRODUCTION) {
        res.status(403).json({
          error:
            'Trial entitlement activation is disabled in production. Use verified PayPal, QRIS, or Credit Wallet checkout.',
        });
        return;
      }

      const { videoId, videoTitle, thumbnailUrl, resumeSeconds } = req.body as {
        videoId?: unknown;
        videoTitle?: unknown;
        thumbnailUrl?: unknown;
        resumeSeconds?: unknown;
      };

      if (!isValidSafeId(videoId)) {
        res.status(400).json({ error: 'Invalid videoId.' });
        return;
      }

      const now = Date.now();
      const uid = req.user!.uid;
      const safeResume =
        typeof resumeSeconds === 'number'
          ? Math.max(0, Math.min(36000, Math.floor(resumeSeconds)))
          : PREVIEW_LIMIT_SECONDS;

      const record: ServerEntitlement = {
        id: `ent_${uid.slice(0, 8)}_${videoId}`,
        userId: uid,
        videoId,
        videoTitle:
          typeof videoTitle === 'string' ? videoTitle.slice(0, 140) : videoId,
        thumbnailUrl:
          typeof thumbnailUrl === 'string' ? thumbnailUrl.slice(0, 500) : '',
        grantedAtMs: now,
        expiresAtMs: now + ACCESS_WINDOW_MS,
        resumeSeconds: safeResume,
        status: 'active',
        source: 'phase3_trial_pass',
      };

      try {
        await upsertTrialEntitlementSql(record);
        res.json({
          entitlement: {
            id: record.id,
            videoId: record.videoId,
            status: 'active',
            resumeSeconds: record.resumeSeconds,
            expiresAt: new Date(record.expiresAtMs).toISOString(),
            remainingDays: 30,
          },
        });
      } catch (err) {
        res.status(isSqlConfigured() ? 500 : 503).json({
          error: err instanceof Error ? err.message : 'Unable to activate pass.',
        });
      }
    }
  );

  // =========================================================================
  // PHASE 4: CREDIT WALLET, PAYPAL, QRIS, WEBHOOKS, CREATOR PAYOUTS & REFUNDS
  // =========================================================================

  // Viewer Wallet, Immutable Ledger, and Purchase History
  app.get('/api/wallet/me', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const snapshot = await getWalletSnapshotSql(req.user!.uid);
      res.json({
        ...snapshot,
        serverTimeIso: new Date().toISOString(),
      });
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to load wallet.',
      });
    }
  });

  // Spend Credits to Unlock Content (Atomic anti-double-spend + idempotency)
  app.post('/api/wallet/spend', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.user!.uid;
    const idemKey = getIdempotencyKey(req);
    const { videoId, resumeSeconds } = req.body as {
      videoId?: unknown;
      resumeSeconds?: unknown;
    };

    if (!isValidSafeId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId.' });
      return;
    }

    const resolvedVideo = await resolveServerVideoEntry(
      videoId,
      firebaseConfig.projectId,
      firebaseConfig.firestoreDatabaseId
    );
    if (!resolvedVideo) {
      res.status(404).json({ error: 'Published video release not found.' });
      return;
    }
    if (
      resolvedVideo.priceUsd === 0 &&
      resolvedVideo.priceIdr === 0 &&
      resolvedVideo.creditCost === 0
    ) {
      res.status(400).json({ error: 'Free release does not require credits.' });
      return;
    }

    try {
      const paymentId = `pay_cr_${crypto.randomUUID().slice(0, 12)}`;
      const result = await spendCreditsAtomicSql({
        uid,
        userEmail: req.user!.email,
        video: resolvedVideo,
        resumeSeconds: typeof resumeSeconds === 'number' ? resumeSeconds : 0,
        paymentId,
        idemKey,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to spend credits.',
      });
    }
  });

  // Create PayPal Order (Server-side pricing + real PayPal REST or Sandbox Preview)
  app.post('/api/payments/paypal/create-order', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.user!.uid;
    const idemKey = getIdempotencyKey(req);
    const { purpose, targetId, resumeSeconds } = req.body as {
      purpose?: unknown;
      targetId?: unknown;
      resumeSeconds?: unknown;
    };

    if (
      (purpose !== 'video_unlock' && purpose !== 'credit_topup') ||
      !isValidSafeId(targetId)
    ) {
      res.status(400).json({ error: 'Invalid payment purpose or targetId.' });
      return;
    }

    const useLivePayPal = isPayPalConfigured();
    const paypalPaymentLink = !useLivePayPal ? getPayPalPaymentLink() : null;
    if (IS_PRODUCTION && !useLivePayPal && !paypalPaymentLink) {
      res.status(503).json({
        error: 'PayPal gateway credentials are not configured in production.',
      });
      return;
    }

    let amountUsd = 0;
    let targetTitle = '';
    let creditsDelta = 0;

    if (purpose === 'credit_topup') {
      const pkg = SERVER_CREDIT_PACKAGES[targetId];
      if (!pkg) {
        res.status(404).json({ error: 'Credit package not found.' });
        return;
      }
      amountUsd = pkg.priceUsd;
      targetTitle = pkg.name;
      creditsDelta = pkg.credits + pkg.bonusCredits;
    } else {
      const vid = await resolveServerVideoEntry(
        targetId,
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId
      );
      if (!vid) {
        res.status(404).json({ error: 'Published release not found.' });
        return;
      }
      if (vid.priceUsd === 0 && vid.priceIdr === 0 && vid.creditCost === 0) {
        res.status(400).json({ error: 'Free release does not require payment.' });
        return;
      }
      amountUsd = vid.priceUsd;
      targetTitle = vid.title;
    }

    try {
      const early = await precheckCreateOrderSql({
        scope: 'pp_create',
        uid,
        idemKey,
        purpose: purpose as PaymentPurpose,
        targetId,
      });
      if (early) {
        res.status(early.status).json(early.body);
        return;
      }
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Unable to validate checkout state.',
      });
      return;
    }

    const paymentId = `pay_pp_${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    let gatewayOrderId = `SBX-PP-${paymentId}`;
    let approvalUrl = '';
    let gatewayMode: PaymentGatewayMode = 'sandbox_preview';

    if (useLivePayPal) {
      try {
        const origin =
          process.env.APP_URL || `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
        const ppOrder = await createLivePayPalOrder({
          orderId: paymentId,
          amountUsd,
          description: `DELOKEN: ${targetTitle}`,
          returnUrl: `${origin}/?paypalReturn=1&paymentId=${paymentId}`,
          cancelUrl: `${origin}/?paypalCancel=1&paymentId=${paymentId}`,
        });
        gatewayOrderId = ppOrder.paypalOrderId;
        approvalUrl = ppOrder.approvalUrl;
        gatewayMode = 'live';
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'PayPal API order creation failed.',
        });
        return;
      }
    } else if (paypalPaymentLink) {
      gatewayMode = 'payment_link';
      gatewayOrderId = `PP-LINK-${paymentId.slice(-8).toUpperCase()}`;
      approvalUrl = paypalPaymentLink;
    }

    const sandboxCaptureToken =
      gatewayMode === 'sandbox_preview'
        ? signSandboxOrderToken(paymentId, uid, amountUsd)
        : undefined;

    const order: PaymentOrderRecord = {
      id: paymentId,
      userId: uid,
      userEmail: req.user!.email,
      purpose: purpose as PaymentPurpose,
      targetId,
      targetTitle,
      method: 'paypal',
      amount: amountUsd,
      currency: 'USD',
      creditsDelta,
      status: 'pending',
      gatewayOrderId,
      gatewayMode,
      approvalUrl: approvalUrl || undefined,
      expiresAt: new Date(now + PAYMENT_TTL_MS).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    try {
      const responseBody = {
        payment: order,
        sandboxCaptureToken,
        resumeSeconds: typeof resumeSeconds === 'number' ? resumeSeconds : 0,
      };
      const finalResp = await savePendingPaymentOrderSql({
        scope: 'pp_create',
        uid,
        idemKey,
        order,
        responseBody,
      });
      res.status(finalResp.status).json(finalResp.body);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to store PayPal order.',
      });
    }
  });

  // Capture & Server-Verify PayPal Order
  app.post('/api/payments/paypal/capture', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.user!.uid;
    const idemKey = getIdempotencyKey(req);
    const { paymentId, sandboxCaptureToken, resumeSeconds } = req.body as {
      paymentId?: unknown;
      sandboxCaptureToken?: unknown;
      resumeSeconds?: unknown;
    };

    if (!isValidSafeId(paymentId)) {
      res.status(400).json({ error: 'Invalid paymentId.' });
      return;
    }

    let payment: PaymentOrderRecord | null = null;
    try {
      const cached = await checkIdempotencySql('pp_capture', uid, idemKey);
      if (cached) {
        res.status(cached.status).json(cached.body);
        return;
      }
      payment = await getPaymentByIdSql(paymentId);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Unable to look up PayPal order.',
      });
      return;
    }

    if (!payment || payment.userId !== uid || payment.method !== 'paypal') {
      res.status(404).json({ error: 'PayPal payment order not found.' });
      return;
    }

    if (payment.status === 'completed') {
      try {
        const snap = await getPaymentStatusSnapshotSql(paymentId, uid);
        res.json({ payment, wallet: snap?.wallet });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to read payment snapshot.',
        });
      }
      return;
    }

    if (payment.status !== 'pending') {
      res.status(409).json({
        error: `PayPal order cannot be captured from status '${payment.status}'.`,
      });
      return;
    }

    if (payment.gatewayMode === 'live') {
      try {
        const cap = await captureLivePayPalOrder(payment.gatewayOrderId);
        if (!cap.completed || Math.abs(cap.capturedUsd - payment.amount) > 0.02) {
          res.status(402).json({ error: 'PayPal capture incomplete or amount mismatch.' });
          return;
        }
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'PayPal capture verification failed.',
        });
        return;
      }
    } else if (payment.gatewayMode === 'payment_link') {
      res.status(409).json({
        error:
          'PayPal Payment Link orders activate via PayPal webhook or Admin verification after payment is received.',
      });
      return;
    } else {
      if (IS_PRODUCTION) {
        res.status(403).json({ error: 'Sandbox PayPal capture is disabled in production.' });
        return;
      }
      const expectedToken = signSandboxOrderToken(payment.id, uid, payment.amount);
      const tokStr = typeof sandboxCaptureToken === 'string' ? sandboxCaptureToken : '';
      const a = Buffer.from(expectedToken, 'utf8');
      const b = Buffer.from(tokStr, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.status(403).json({ error: 'Invalid server sandbox capture signature.' });
        return;
      }
    }

    const videoEntry =
      payment.purpose === 'video_unlock'
        ? await resolveServerVideoEntry(
            payment.targetId,
            firebaseConfig.projectId,
            firebaseConfig.firestoreDatabaseId
          )
        : null;

    try {
      const fulfilled = await fulfillPaymentAtomicSql({
        paymentId,
        videoEntry,
        resumeSeconds: typeof resumeSeconds === 'number' ? resumeSeconds : 0,
        idemScope: 'pp_capture',
        idemUid: uid,
        idemKey,
      });
      if (fulfilled.notFound) {
        res.status(404).json({ error: 'Order missing.' });
        return;
      }
      if (fulfilled.invalidStatus) {
        res.status(409).json({
          error: `Order cannot be fulfilled from status '${fulfilled.invalidStatus}'.`,
        });
        return;
      }
      res.status(200).json({
        payment: fulfilled.payment,
        purchase: fulfilled.purchase,
        entitlement: fulfilled.entitlement ?? null,
        wallet: fulfilled.wallet,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to capture PayPal payment.',
      });
    }
  });

  // Create QRIS Indonesia Charge (Midtrans Core API or EMVCo Sandbox Preview)
  app.post('/api/payments/qris/create', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.user!.uid;
    const idemKey = getIdempotencyKey(req);
    const { purpose, targetId, resumeSeconds } = req.body as {
      purpose?: unknown;
      targetId?: unknown;
      resumeSeconds?: unknown;
    };

    if (
      (purpose !== 'video_unlock' && purpose !== 'credit_topup') ||
      !isValidSafeId(targetId)
    ) {
      res.status(400).json({ error: 'Invalid payment purpose or targetId.' });
      return;
    }

    const useLiveMidtrans = isMidtransConfigured();
    if (IS_PRODUCTION && !useLiveMidtrans) {
      res.status(503).json({
        error: 'Indonesian QRIS gateway credentials are not configured in production.',
      });
      return;
    }

    let amountIdr = 0;
    let targetTitle = '';
    let creditsDelta = 0;

    if (purpose === 'credit_topup') {
      const pkg = SERVER_CREDIT_PACKAGES[targetId];
      if (!pkg) {
        res.status(404).json({ error: 'Credit package not found.' });
        return;
      }
      amountIdr = pkg.priceIdr;
      targetTitle = pkg.name;
      creditsDelta = pkg.credits + pkg.bonusCredits;
    } else {
      const vid = await resolveServerVideoEntry(
        targetId,
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId
      );
      if (!vid) {
        res.status(404).json({ error: 'Published release not found.' });
        return;
      }
      if (vid.priceUsd === 0 && vid.priceIdr === 0 && vid.creditCost === 0) {
        res.status(400).json({ error: 'Free release does not require payment.' });
        return;
      }
      amountIdr = vid.priceIdr;
      targetTitle = vid.title;
    }

    try {
      const early = await precheckCreateOrderSql({
        scope: 'qris_create',
        uid,
        idemKey,
        purpose: purpose as PaymentPurpose,
        targetId,
      });
      if (early) {
        res.status(early.status).json(early.body);
        return;
      }
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Unable to validate QRIS checkout.',
      });
      return;
    }

    const paymentId = `pay_qr_${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    let qrString = '';
    let gatewayOrderId = `DELOKEN-QRIS-${paymentId}`;
    let gatewayMode: 'live' | 'sandbox_preview' = 'sandbox_preview';

    if (useLiveMidtrans) {
      try {
        const mt = await createLiveMidtransQris({
          orderId: paymentId,
          amountIdr,
        });
        qrString = mt.qrString;
        gatewayOrderId = mt.transactionId;
        gatewayMode = 'live';
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Midtrans QRIS charge creation failed.',
        });
        return;
      }
    } else {
      qrString = buildQrisPayloadString(paymentId, amountIdr);
    }

    const order: PaymentOrderRecord = {
      id: paymentId,
      userId: uid,
      userEmail: req.user!.email,
      purpose: purpose as PaymentPurpose,
      targetId,
      targetTitle,
      method: 'qris',
      amount: amountIdr,
      currency: 'IDR',
      creditsDelta,
      status: 'pending',
      gatewayOrderId,
      gatewayMode,
      qrString,
      expiresAt: new Date(now + PAYMENT_TTL_MS).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    try {
      const responseBody = {
        payment: order,
        resumeSeconds: typeof resumeSeconds === 'number' ? resumeSeconds : 0,
      };
      const result = await savePendingPaymentOrderSql({
        scope: 'qris_create',
        uid,
        idemKey,
        order,
        responseBody,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to store QRIS order.',
      });
    }
  });

  // Payment Status Polling (Owner-verified)
  app.get('/api/payments/:paymentId/status', requireAuth, async (req: AuthedRequest, res) => {
    const paymentId = req.params.paymentId;
    if (!isValidSafeId(paymentId)) {
      res.status(400).json({ error: 'Invalid paymentId.' });
      return;
    }
    try {
      const snapshot = await getPaymentStatusSnapshotSql(paymentId, req.user!.uid);
      if (!snapshot) {
        res.status(404).json({ error: 'Payment not found.' });
        return;
      }
      res.json(snapshot);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to fetch payment status.',
      });
    }
  });

  // Non-production QRIS Sandbox Settlement (Blocked with 403 in production)
  app.post(
    '/api/payments/qris/sandbox-settle',
    requireAuth,
    async (req: AuthedRequest, res) => {
      if (IS_PRODUCTION) {
        res.status(403).json({
          error:
            'Simulated QRIS settlement is strictly forbidden in production. Payments settle only via authenticated gateway webhooks.',
        });
        return;
      }

      const uid = req.user!.uid;
      const { paymentId, resumeSeconds } = req.body as {
        paymentId?: unknown;
        resumeSeconds?: unknown;
      };
      if (!isValidSafeId(paymentId)) {
        res.status(400).json({ error: 'Invalid paymentId.' });
        return;
      }

      let existingPayment: PaymentOrderRecord | null = null;
      try {
        existingPayment = await getPaymentByIdSql(paymentId);
      } catch (err) {
        res.status(isSqlConfigured() ? 500 : 503).json({
          error: err instanceof Error ? err.message : 'Failed to read QRIS order.',
        });
        return;
      }

      if (!existingPayment || existingPayment.userId !== uid || existingPayment.method !== 'qris') {
        res.status(404).json({ error: 'Pending QRIS order not found.' });
        return;
      }

      const videoEntry =
        existingPayment.purpose === 'video_unlock'
          ? await resolveServerVideoEntry(
              existingPayment.targetId,
              firebaseConfig.projectId,
              firebaseConfig.firestoreDatabaseId
            )
          : null;

      try {
        const settled = await fulfillPaymentAtomicSql({
          paymentId,
          videoEntry,
          resumeSeconds: typeof resumeSeconds === 'number' ? resumeSeconds : 0,
        });
        if (settled.notFound) {
          res.status(404).json({ error: 'QRIS order not found.' });
          return;
        }
        res.json({
          payment: settled.payment,
          purchase: settled.purchase,
          entitlement: settled.entitlement ?? null,
          wallet: settled.wallet,
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to settle sandbox QRIS order.',
        });
      }
    }
  );

  // Authenticated PayPal Webhook
  app.post('/api/webhooks/paypal', async (req, res) => {
    const body = req.body as {
      id?: string;
      event_type?: string;
      resource?: {
        id?: string;
        custom_id?: string;
        amount?: { value?: string; currency_code?: string };
        supplementary_data?: { related_ids?: { order_id?: string } };
      };
    };

    const webhookId = process.env.PAYPAL_WEBHOOK_ID;
    if (webhookId && isPayPalConfigured()) {
      try {
        const token = await getPayPalAccessToken();
        const base =
          process.env.PAYPAL_MODE === 'live'
            ? 'https://api-m.paypal.com'
            : 'https://api-m.sandbox.paypal.com';
        const verifyRes = await fetch(`${base}/v1/notifications/verify-webhook-signature`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            auth_algo: req.headers['paypal-auth-algo'],
            cert_url: req.headers['paypal-cert-url'],
            transmission_id: req.headers['paypal-transmission-id'],
            transmission_sig: req.headers['paypal-transmission-sig'],
            transmission_time: req.headers['paypal-transmission-time'],
            webhook_id: webhookId,
            webhook_event: body,
          }),
        });
        const verifyJson = (await verifyRes.json()) as { verification_status?: string };
        if (!verifyRes.ok || verifyJson.verification_status !== 'SUCCESS') {
          res.status(401).json({ error: 'Invalid PayPal webhook signature.' });
          return;
        }
      } catch {
        res.status(401).json({ error: 'PayPal webhook verification failed.' });
        return;
      }
    } else {
      const secret = process.env.PAYPAL_WEBHOOK_SECRET || (!IS_PRODUCTION ? PLAYBACK_SECRET : '');
      const sigHeader = String(req.headers['x-vyora-webhook-signature'] || '');
      if (!secret || !sigHeader) {
        res.status(401).json({ error: 'Missing PayPal webhook authentication.' });
        return;
      }
      const expected = crypto
        .createHmac('sha256', secret)
        .update(JSON.stringify(body))
        .digest('hex');
      const a = Buffer.from(expected, 'utf8');
      const b = Buffer.from(sigHeader, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.status(401).json({ error: 'Invalid PayPal webhook HMAC signature.' });
        return;
      }
    }

    const eventId = body.id || '';
    if (!eventId) {
      res.status(400).json({ error: 'Missing webhook event id.' });
      return;
    }

    const webhookKey = `pp:${eventId}`;
    const targetPaymentId = body.resource?.custom_id || '';
    const gatewayOrderId =
      body.resource?.supplementary_data?.related_ids?.order_id || body.resource?.id || '';

    try {
      if (await isWebhookProcessedSql(webhookKey)) {
        res.json({ ok: true, duplicate: true });
        return;
      }

      const payment = await findPaymentForWebhookSql(targetPaymentId, gatewayOrderId);
      const reportedUsd = Number(body.resource?.amount?.value);
      const amountMatches =
        !Number.isFinite(reportedUsd) ||
        !payment ||
        Math.abs(reportedUsd - payment.amount) <= 0.02;

      if (
        payment &&
        amountMatches &&
        (body.event_type === 'PAYMENT.CAPTURE.COMPLETED' ||
          body.event_type === 'CHECKOUT.ORDER.APPROVED')
      ) {
        const video =
          payment.purpose === 'video_unlock'
            ? await resolveServerVideoEntry(
                payment.targetId,
                firebaseConfig.projectId,
                firebaseConfig.firestoreDatabaseId
              )
            : null;
        const settled = await fulfillPaymentAtomicSql({
          paymentId: payment.id,
          videoEntry: video,
          webhookEventKey: webhookKey,
        });
        res.json({ ok: true, duplicate: Boolean(settled.duplicateWebhook) });
        return;
      }

      const rec = await recordWebhookOnlyOrFailureSql({ webhookEventKey: webhookKey });
      res.json({ ok: true, duplicate: rec.duplicate });
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'PayPal webhook processing failed.',
      });
    }
  });

  // Authenticated Indonesian QRIS Webhook (Midtrans SHA-512 or HMAC)
  app.post('/api/webhooks/qris', async (req, res) => {
    const body = req.body as {
      order_id?: string;
      status_code?: string;
      gross_amount?: string;
      transaction_status?: string;
      signature_key?: string;
      transaction_id?: string;
    };

    const orderId = body.order_id || '';
    const statusCode = body.status_code || '200';
    const grossAmount = body.gross_amount || '';

    if (isMidtransConfigured()) {
      const valid = verifyMidtransWebhookSignature({
        orderId,
        statusCode,
        grossAmount,
        signatureKey: body.signature_key || '',
      });
      if (!valid) {
        res.status(401).json({ error: 'Invalid Midtrans QRIS webhook signature.' });
        return;
      }
    } else {
      const secret = process.env.QRIS_WEBHOOK_SECRET || (!IS_PRODUCTION ? PLAYBACK_SECRET : '');
      const sigHeader = String(req.headers['x-vyora-webhook-signature'] || '');
      if (!secret || !sigHeader) {
        res.status(401).json({ error: 'Missing QRIS webhook authentication.' });
        return;
      }
      const expected = crypto
        .createHmac('sha256', secret)
        .update(JSON.stringify(body))
        .digest('hex');
      const a = Buffer.from(expected, 'utf8');
      const b = Buffer.from(sigHeader, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.status(401).json({ error: 'Invalid QRIS webhook signature.' });
        return;
      }
    }

    if (!isValidSafeId(orderId)) {
      res.status(400).json({ error: 'Invalid order_id.' });
      return;
    }

    const eventKey = `qris:${orderId}:${body.transaction_status || 'unknown'}`;

    try {
      if (await isWebhookProcessedSql(eventKey)) {
        res.json({ ok: true, duplicate: true });
        return;
      }

      const payment = await getPaymentByIdSql(orderId);
      if (!payment) {
        res.status(404).json({ error: 'QRIS payment order not found.' });
        return;
      }

      const parsedGross = Number(grossAmount);
      const qrisAmountValid =
        !grossAmount ||
        (Number.isFinite(parsedGross) && Math.round(parsedGross) === payment.amount);

      if (
        qrisAmountValid &&
        (body.transaction_status === 'settlement' ||
          body.transaction_status === 'capture')
      ) {
        const video =
          payment.purpose === 'video_unlock'
            ? await resolveServerVideoEntry(
                payment.targetId,
                firebaseConfig.projectId,
                firebaseConfig.firestoreDatabaseId
              )
            : null;
        const settled = await fulfillPaymentAtomicSql({
          paymentId: payment.id,
          videoEntry: video,
          webhookEventKey: eventKey,
        });
        res.json({
          ok: true,
          duplicate: Boolean(settled.duplicateWebhook),
          status: settled.payment?.status ?? 'completed',
        });
        return;
      }

      const nextStatus =
        body.transaction_status === 'expire'
          ? 'expired'
          : body.transaction_status === 'cancel' || body.transaction_status === 'deny'
          ? 'failed'
          : undefined;

      const recorded = await recordWebhookOnlyOrFailureSql({
        webhookEventKey: eventKey,
        paymentId: orderId,
        nextStatus,
      });
      if (recorded.notFound) {
        res.status(404).json({ error: 'QRIS payment order not found.' });
        return;
      }
      res.json({ ok: true, duplicate: recorded.duplicate, status: recorded.status });
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'QRIS webhook processing failed.',
      });
    }
  });

  // =========================================================================
  // CREATOR EARNINGS & PAYOUTS
  // =========================================================================

  app.get('/api/creator/earnings/me', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const summary = await getCreatorEarningsSummarySql(req.user!.uid);
      res.json(summary);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Unable to load creator earnings.',
      });
    }
  });

  app.post('/api/creator/payouts/request', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.user!.uid;
    const idemKey = getIdempotencyKey(req);
    const { creatorName, currency, amount, method, destination } = req.body as {
      creatorName?: unknown;
      currency?: unknown;
      amount?: unknown;
      method?: unknown;
      destination?: unknown;
    };

    const validMethod =
      method === 'bank_transfer_idr' ||
      method === 'ewallet_idr' ||
      method === 'paypal_usd'
        ? method
        : null;

    if (
      (currency !== 'USD' && currency !== 'IDR') ||
      !validMethod ||
      (currency === 'USD' && validMethod !== 'paypal_usd') ||
      (currency === 'IDR' &&
        validMethod !== 'bank_transfer_idr' &&
        validMethod !== 'ewallet_idr') ||
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      typeof destination !== 'string' ||
      destination.trim().length < 4
    ) {
      res.status(400).json({ error: 'Invalid payout request fields or currency/channel mismatch.' });
      return;
    }

    try {
      const result = await requestCreatorPayoutAtomicSql({
        uid,
        creatorName:
          typeof creatorName === 'string' && creatorName.trim().length >= 2
            ? creatorName.trim().slice(0, 80)
            : req.user!.email || 'DELOKEN Creator',
        currency,
        amount,
        method: validMethod,
        destination: destination.trim().slice(0, 160),
        payoutId: `payo_${crypto.randomUUID().slice(0, 10)}`,
        idemKey,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to request creator payout.',
      });
    }
  });

  // =========================================================================
  // ADMIN FINANCE, REFUNDS, PAYOUT APPROVALS & COMMISSION SYNC
  // =========================================================================

  app.get('/api/admin/finance/overview', requireAdmin, async (_req, res) => {
    try {
      const overview = await getAdminFinanceOverviewSql();
      res.json(overview);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to load admin overview.',
      });
    }
  });

  app.post('/api/admin/refunds', requireAdmin, async (req: AuthedRequest, res) => {
    const idemKey = getIdempotencyKey(req);
    const { paymentId } = req.body as { paymentId?: unknown };
    if (!isValidSafeId(paymentId)) {
      res.status(400).json({ error: 'Invalid paymentId.' });
      return;
    }

    try {
      const result = await refundPaymentAtomicSql({
        adminUid: req.user!.uid,
        paymentId,
        idemKey,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Refund processing failed.',
      });
    }
  });

  app.post('/api/admin/payments/:paymentId/approve', requireAdmin, async (req: AuthedRequest, res) => {
    const paymentId = req.params.paymentId;
    const idemKey = getIdempotencyKey(req);
    if (!isValidSafeId(paymentId)) {
      res.status(400).json({ error: 'Invalid paymentId.' });
      return;
    }

    try {
      const cached = await checkIdempotencySql('admin_approve', req.user!.uid, idemKey);
      if (cached) {
        res.status(cached.status).json(cached.body);
        return;
      }

      const payment = await getPaymentByIdSql(paymentId);
      if (!payment) {
        res.status(404).json({ error: 'Payment order not found.' });
        return;
      }

      if (
        payment.status === 'refunded' ||
        payment.status === 'failed' ||
        payment.status === 'expired'
      ) {
        res.status(400).json({
          error: `Cannot approve payment in '${payment.status}' status.`,
        });
        return;
      }

      const videoEntry =
        payment.purpose === 'video_unlock'
          ? await resolveServerVideoEntry(
              payment.targetId,
              firebaseConfig.projectId,
              firebaseConfig.firestoreDatabaseId
            )
          : null;

      const settled = await fulfillPaymentAtomicSql({
        paymentId,
        videoEntry,
        idemScope: 'admin_approve',
        idemUid: req.user!.uid,
        idemKey,
      });

      if (settled.notFound) {
        res.status(404).json({ error: 'Payment order not found.' });
        return;
      }
      if (settled.invalidStatus) {
        res.status(400).json({
          error: `Cannot approve payment in '${settled.invalidStatus}' status.`,
        });
        return;
      }

      const overview = await getAdminFinanceOverviewSql();
      res.json({
        ok: true,
        payment: settled.payment,
        overview,
      });
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to approve pending payment.',
      });
    }
  });

  app.post('/api/admin/payouts/:payoutId/status', requireAdmin, async (req, res) => {
    const payoutId = req.params.payoutId;
    const { status, adminNote } = req.body as {
      status?: unknown;
      adminNote?: unknown;
    };

    if (
      !isValidSafeId(payoutId) ||
      (status !== 'processing' && status !== 'paid' && status !== 'rejected')
    ) {
      res.status(400).json({ error: 'Invalid payoutId or status.' });
      return;
    }

    try {
      const result = await updatePayoutStatusSql({
        payoutId,
        status,
        adminNote: typeof adminNote === 'string' ? adminNote : undefined,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to update payout status.',
      });
    }
  });

  app.post('/api/admin/settings', requireAdmin, async (req, res) => {
    const { commissionPercent, minPriceUsd, minPriceIdr } = req.body as {
      commissionPercent?: unknown;
      minPriceUsd?: unknown;
      minPriceIdr?: unknown;
    };

    if (
      typeof commissionPercent !== 'number' ||
      commissionPercent < 0 ||
      commissionPercent > 50
    ) {
      res.status(400).json({ error: 'Invalid commissionPercent (0-50).' });
      return;
    }

    try {
      await updatePlatformSettingsSql({
        commissionPercent,
        minPriceUsd: typeof minPriceUsd === 'number' ? minPriceUsd : undefined,
        minPriceIdr: typeof minPriceIdr === 'number' ? minPriceIdr : undefined,
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(isSqlConfigured() ? 500 : 503).json({
        error: err instanceof Error ? err.message : 'Failed to update settings.',
      });
    }
  });

  // =========================================================================
  // ADMIN VIDEO LIFECYCLE: ARCHIVE, RESTORE & PERMANENT DELETE
  // =========================================================================

  app.get('/api/admin/video-deletion-jobs', requireAdmin, async (_req, res) => {
    try {
      const jobs = await fetchDeletionJobs(40);
      res.json({ jobs });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load video deletion audit logs.',
      });
    }
  });

  app.get('/api/admin/videos/:videoId/asset-info', requireAdmin, async (req: AuthedRequest, res) => {
    const videoId = req.params.videoId;
    if (!isValidSafeId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId.' });
      return;
    }

    try {
      const bearerToken = req.user!.rawIdToken;
      const [videoDoc, assetDoc, sqlMedia, latestJob] = await Promise.all([
        firestoreGetDocument(
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          'videos',
          videoId,
          bearerToken
        ),
        firestoreGetDocument(
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          'video_assets',
          videoId,
          bearerToken
        ),
        fetchStoredMediaBinding(videoId).catch(() => null),
        fetchLatestDeletionJob(videoId).catch(() => null),
      ]);

      if (!videoDoc.exists && !latestJob) {
        res.status(404).json({ error: 'Video not found.' });
        return;
      }

      const rawProvider =
        assetDoc.fields.provider?.stringValue || sqlMedia?.provider || '';
      const rawRef =
        assetDoc.fields.assetRef?.stringValue || sqlMedia?.assetRef || '';
      const normalized =
        rawProvider || rawRef
          ? normalizeMediaSource(rawProvider, rawRef)
          : {
              provider: (latestJob?.provider || 'unknown') as NormalizedMediaProvider,
              assetRef: '',
            };

      const title =
        videoDoc.fields.title?.stringValue ||
        latestJob?.videoTitleSnapshot ||
        videoId;
      const status = (videoDoc.fields.status?.stringValue ||
        (latestJob?.status === 'completed' ? 'deletion_pending' : 'draft')) as ContentStatus;
      const previousStatus = (videoDoc.fields.previousStatus?.stringValue ||
        '') as ContentStatus | '';
      const thumbnailUrl = videoDoc.fields.thumbnailUrl?.stringValue || '';
      const creatorId =
        videoDoc.fields.creatorId?.stringValue ||
        assetDoc.fields.creatorId?.stringValue ||
        sqlMedia?.creatorId ||
        '';

      const assetRefFingerprint =
        rawRef
          ? buildAssetRefFingerprint(normalized.provider, normalized.assetRef)
          : latestJob?.assetRefFingerprint || 'unknown:unavailable';

      const assetInfo: AdminVideoAssetInfo = {
        videoId,
        title,
        status,
        previousStatus,
        provider: normalized.provider,
        assetRefFingerprint,
        isExternalPlatform: isExternalLinkProvider(normalized.provider),
        externalMediaWarning: getExternalPlatformWarning(normalized.provider),
        thumbnailUrl,
        creatorId,
      };

      res.json({ assetInfo, latestJob });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to inspect video asset metadata.',
      });
    }
  });

  app.post('/api/admin/videos/:videoId/archive', requireAdmin, async (req: AuthedRequest, res) => {
    const videoId = req.params.videoId;
    if (!isValidSafeId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId.' });
      return;
    }

    const body = (req.body || {}) as { moderationNote?: unknown };
    const rawNote = typeof body.moderationNote === 'string' ? body.moderationNote.trim().slice(0, 500) : '';

    try {
      const bearerToken = req.user!.rawIdToken;
      const videoDoc = await firestoreGetDocument(
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId,
        'videos',
        videoId,
        bearerToken
      );

      if (!videoDoc.exists) {
        res.status(404).json({ error: 'Video not found.' });
        return;
      }

      const currentStatus = (videoDoc.fields.status?.stringValue || 'draft') as ContentStatus;
      if (currentStatus === 'deletion_pending') {
        res.status(409).json({
          error: 'Video sedang dalam proses penghapusan permanen dan tidak dapat diarsipkan.',
        });
        return;
      }

      const existingPrevious = (videoDoc.fields.previousStatus?.stringValue || '') as ContentStatus | '';
      const previousStatus =
        currentStatus === 'archived'
          ? VALID_RESTORABLE_STATUSES.has(existingPrevious as ContentStatus)
            ? existingPrevious
            : ''
          : VALID_RESTORABLE_STATUSES.has(currentStatus)
          ? currentStatus
          : '';

      const nextNote =
        rawNote || videoDoc.fields.moderationNote?.stringValue || 'Archived by Admin';

      await firestoreCommitVideoFields(
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId,
        videoId,
        {
          status: { stringValue: 'archived' },
          previousStatus: { stringValue: previousStatus },
          moderationNote: { stringValue: nextNote },
        },
        bearerToken
      );

      blockedVideoStatuses.set(videoId, 'archived');

      res.json({
        ok: true,
        videoId,
        status: 'archived' as const,
        previousStatus,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to archive video.',
      });
    }
  });

  app.post('/api/admin/videos/:videoId/restore', requireAdmin, async (req: AuthedRequest, res) => {
    const videoId = req.params.videoId;
    if (!isValidSafeId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId.' });
      return;
    }

    const body = (req.body || {}) as {
      targetStatus?: unknown;
      moderationNote?: unknown;
    };
    const requestedTarget =
      typeof body.targetStatus === 'string' &&
      VALID_RESTORABLE_STATUSES.has(body.targetStatus as ContentStatus)
        ? (body.targetStatus as ContentStatus)
        : null;
    const rawNote =
      typeof body.moderationNote === 'string' ? body.moderationNote.trim().slice(0, 500) : '';

    try {
      const bearerToken = req.user!.rawIdToken;
      const videoDoc = await firestoreGetDocument(
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId,
        'videos',
        videoId,
        bearerToken
      );

      if (!videoDoc.exists) {
        res.status(404).json({ error: 'Video not found.' });
        return;
      }

      const currentStatus = (videoDoc.fields.status?.stringValue || 'draft') as ContentStatus;
      if (currentStatus === 'deletion_pending') {
        res.status(409).json({
          error: 'Video sedang dalam proses penghapusan permanen.',
        });
        return;
      }
      if (currentStatus !== 'archived') {
        res.status(409).json({
          error: `Video tidak berada dalam status arsip (status saat ini: ${currentStatus}).`,
        });
        return;
      }

      const storedPrevious = (videoDoc.fields.previousStatus?.stringValue || '') as ContentStatus | '';
      const hasValidPrevious = VALID_RESTORABLE_STATUSES.has(
        storedPrevious as ContentStatus
      );

      let restoredStatus: ContentStatus;
      if (hasValidPrevious) {
        restoredStatus = storedPrevious as ContentStatus;
      } else if (requestedTarget) {
        restoredStatus = requestedTarget;
      } else {
        res.status(400).json({
          error:
            'Status asal video tidak tersedia. Pilih status tujuan pemulihan secara eksplisit (tidak dipublikasikan otomatis).',
          code: 'TARGET_STATUS_REQUIRED',
        });
        return;
      }

      const existingPublishedAt = videoDoc.fields.publishedAt?.stringValue || '';
      const nextPublishedAt =
        restoredStatus === 'published' && !existingPublishedAt
          ? new Date().toISOString().slice(0, 10)
          : existingPublishedAt;
      const nextNote =
        rawNote || `Restored by Admin to ${restoredStatus.replace('_', ' ')}`;

      await firestoreCommitVideoFields(
        firebaseConfig.projectId,
        firebaseConfig.firestoreDatabaseId,
        videoId,
        {
          status: { stringValue: restoredStatus },
          previousStatus: { stringValue: '' },
          publishedAt: { stringValue: nextPublishedAt },
          moderationNote: { stringValue: nextNote },
        },
        bearerToken
      );

      blockedVideoStatuses.delete(videoId);

      res.json({
        ok: true,
        videoId,
        status: restoredStatus,
        restoredFromPreviousStatus: hasValidPrevious,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to restore archived video.',
      });
    }
  });

  interface PermanentDeleteParams {
    videoId: string;
    adminUid: string;
    bearerToken: string;
    confirmationMode: 'exact_title' | 'bulk_verified';
    confirmationText?: string;
  }

  type PermanentDeleteOutcome =
    | {
        ok: true;
        idempotent?: boolean;
        job: VideoDeletionJobRecord;
        preservedFinancialRecords: true;
      }
    | {
        ok: false;
        status: number;
        error: string;
        code?: string;
        job?: VideoDeletionJobRecord;
      };

  const performPermanentVideoDelete = async (
    params: PermanentDeleteParams
  ): Promise<PermanentDeleteOutcome> => {
    const { videoId, adminUid, bearerToken, confirmationMode, confirmationText = '' } = params;
    if (!isValidSafeId(videoId)) {
      return { ok: false, status: 400, error: 'Invalid videoId.' };
    }

    let videoDoc;
    let assetDoc;
    let sqlMedia: CreatorMediaBinding | null = null;
    let priorJob: VideoDeletionJobRecord | null = null;

    try {
      [videoDoc, assetDoc, sqlMedia, priorJob] = await Promise.all([
        firestoreGetDocument(
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          'videos',
          videoId,
          bearerToken
        ),
        firestoreGetDocument(
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          'video_assets',
          videoId,
          bearerToken
        ),
        fetchStoredMediaBinding(videoId).catch(() => null),
        fetchLatestDeletionJob(videoId).catch(() => null),
      ]);
    } catch (err) {
      return {
        ok: false,
        status: 500,
        error: err instanceof Error ? err.message : 'Failed to read authoritative video records.',
      };
    }

    if (
      priorJob?.status === 'completed' &&
      !videoDoc.exists &&
      !assetDoc.exists &&
      !sqlMedia
    ) {
      blockedVideoStatuses.set(videoId, 'deleted');
      return {
        ok: true,
        idempotent: true,
        job: priorJob,
        preservedFinancialRecords: true,
      };
    }

    const titleSnapshot = (
      videoDoc.fields.title?.stringValue ||
      priorJob?.videoTitleSnapshot ||
      ''
    ).trim();

    if (!titleSnapshot) {
      return { ok: false, status: 404, error: 'Video record not found.' };
    }

    if (confirmationMode === 'exact_title') {
      const rawConfirmation = confirmationText.trim();
      if (
        !rawConfirmation ||
        rawConfirmation.toLowerCase() !== titleSnapshot.toLowerCase()
      ) {
        return {
          ok: false,
          status: 400,
          error: `Konfirmasi penghapusan gagal. Ketik judul video secara persis: "${titleSnapshot}".`,
          code: 'CONFIRMATION_MISMATCH',
        };
      }
    }

    // Never trust client-supplied provider or assetRef: read strictly from server records
    const rawProvider =
      assetDoc.fields.provider?.stringValue || sqlMedia?.provider || '';
    const rawRef =
      assetDoc.fields.assetRef?.stringValue || sqlMedia?.assetRef || '';

    const normalized =
      rawProvider || rawRef
        ? normalizeMediaSource(rawProvider, rawRef)
        : priorJob &&
          (priorJob.providerResult === 'deleted' ||
            priorJob.providerResult === 'already_missing' ||
            priorJob.providerResult === 'external_retained' ||
            priorJob.providerResult === 'shared_preset_retained')
        ? {
            provider: priorJob.provider as NormalizedMediaProvider,
            assetRef: '',
          }
        : { provider: 'unknown' as const, assetRef: '' };

    const providerAlreadyResolved = Boolean(
      priorJob &&
        (priorJob.providerResult === 'deleted' ||
          priorJob.providerResult === 'already_missing' ||
          priorJob.providerResult === 'external_retained' ||
          priorJob.providerResult === 'shared_preset_retained')
    );

    const fingerprint =
      normalized.assetRef
        ? buildAssetRefFingerprint(normalized.provider, normalized.assetRef)
        : priorJob?.assetRefFingerprint || 'unknown:unavailable';
    const externalWarning = getExternalPlatformWarning(normalized.provider);

    // Pre-validate provider & assetRef BEFORE changing status or deleting metadata
    let validatedPrivateFile:
      | ReturnType<typeof validatePrivateStorageAssetRef>
      | null = null;

    if (!providerAlreadyResolved) {
      if (normalized.provider === 'unknown' || !normalized.assetRef) {
        return {
          ok: false,
          status: 422,
          error:
            'Provider media tidak dikenal atau metadata aset video tidak ditemukan. Penghapusan dihentikan aman tanpa menghapus metadata.',
          code: 'UNKNOWN_OR_MISSING_ASSET_PROVIDER',
        };
      }

      if (normalized.provider === 'cloudflare_stream') {
        if (!/^[a-zA-Z0-9_-]{8,128}$/.test(normalized.assetRef)) {
          return {
            ok: false,
            status: 422,
            error:
              'ID aset Cloudflare Stream tidak valid. Penghapusan dihentikan aman tanpa menghapus metadata.',
            code: 'INVALID_CLOUDFLARE_UID',
          };
        }
        if (!isCloudflareStreamConfigured()) {
          return {
            ok: false,
            status: 503,
            error:
              'Kredensial Cloudflare Stream server belum aktif sehingga penghapusan file Cloudflare tidak dapat dilakukan.',
            code: 'CLOUDFLARE_NOT_CONFIGURED',
          };
        }
      } else if (normalized.provider === 'private_storage') {
        validatedPrivateFile = validatePrivateStorageAssetRef(
          UPLOADS_DIR,
          normalized.assetRef
        );
        if (validatedPrivateFile.kind === 'invalid') {
          return {
            ok: false,
            status: 422,
            error:
              'Referensi file penyimpanan lokal tidak valid atau keluar dari direktori upload. Penghapusan dihentikan aman.',
            code: 'INVALID_ASSET_REF',
          };
        }
      } else if (isExternalLinkProvider(normalized.provider)) {
        if (!validateExternalProviderAssetRef(normalized.provider, normalized.assetRef)) {
          return {
            ok: false,
            status: 422,
            error: `Referensi tautan eksternal (${normalized.provider}) tidak valid.`,
            code: 'INVALID_EXTERNAL_REF',
          };
        }
      }
    }

    // 1. Create audit job record BEFORE destructive steps
    const operationId = `del_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    let job: VideoDeletionJobRecord = {
      operationId,
      videoId,
      videoTitleSnapshot: titleSnapshot.slice(0, 140),
      provider: normalized.provider,
      assetRefFingerprint: fingerprint,
      requestedBy: adminUid,
      requestedAt: nowIso,
      status: 'pending',
      providerResult: providerAlreadyResolved
        ? priorJob!.providerResult
        : 'pending',
      firestoreResult:
        !videoDoc.exists && !assetDoc.exists ? 'already_missing' : 'pending',
      sqlResult: !sqlMedia ? 'already_missing' : 'pending',
      thumbnailResult: 'skipped',
      externalMediaWarning: externalWarning,
      errorCode: null,
      errorMessage: null,
      completedAt: null,
    };

    try {
      job = await saveDeletionJob(job);
    } catch (err) {
      return {
        ok: false,
        status: 500,
        error: err instanceof Error ? err.message : 'Unable to create deletion audit record.',
      };
    }

    // 2. Mark Firestore document as deletion_pending tombstone & block playback immediately
    blockedVideoStatuses.set(videoId, 'deletion_pending');
    if (videoDoc.exists) {
      const currentStatus = (videoDoc.fields.status?.stringValue || 'draft') as ContentStatus;
      if (currentStatus !== 'deletion_pending') {
        try {
          await firestoreCommitVideoFields(
            firebaseConfig.projectId,
            firebaseConfig.firestoreDatabaseId,
            videoId,
            {
              status: { stringValue: 'deletion_pending' },
              moderationNote: {
                stringValue: `Permanent deletion in progress (${operationId})`,
              },
            },
            bearerToken
          );
        } catch (err) {
          const safeMsg =
            err instanceof Error
              ? err.message
              : 'Failed to set deletion_pending tombstone.';
          await patchDeletionJob(operationId, {
            status: 'failed',
            errorCode: 'TOMBSTONE_FAILED',
            errorMessage: safeMsg.slice(0, 280),
          }).catch(() => {});
          return {
            ok: false,
            status: 502,
            error: safeMsg,
            code: 'TOMBSTONE_FAILED',
            job,
          };
        }
      }
    }

    // 3. Execute Provider Media Deletion
    if (!providerAlreadyResolved) {
      try {
        if (normalized.provider === 'cloudflare_stream') {
          const cfRes = await deleteCloudflareVideo(normalized.assetRef);
          job.providerResult = cfRes.alreadyMissing ? 'already_missing' : 'deleted';
        } else if (
          normalized.provider === 'private_storage' &&
          validatedPrivateFile
        ) {
          if (validatedPrivateFile.kind === 'shared_preset') {
            job.providerResult = 'shared_preset_retained';
          } else if (validatedPrivateFile.kind === 'uploaded_file') {
            job.providerResult = deleteFileIfExists(validatedPrivateFile.resolvedPath);
          }
        } else if (isExternalLinkProvider(normalized.provider)) {
          job.providerResult = 'external_retained';
        }
        job.status = 'asset_deleted';
        await patchDeletionJob(operationId, {
          status: job.status,
          providerResult: job.providerResult,
        });
      } catch (err) {
        const safeMsg =
          err instanceof Error
            ? err.message
            : 'Provider asset deletion failed.';
        job.status = 'failed';
        job.errorCode = 'PROVIDER_DELETE_FAILED';
        job.errorMessage = safeMsg.slice(0, 280);
        await patchDeletionJob(operationId, {
          status: 'failed',
          providerResult: 'failed',
          errorCode: job.errorCode,
          errorMessage: job.errorMessage,
        }).catch(() => {});
        return {
          ok: false,
          status: 502,
          error: safeMsg,
          code: 'PROVIDER_DELETE_FAILED',
          job,
        };
      }
    } else {
      job.status = 'asset_deleted';
      await patchDeletionJob(operationId, {
        status: 'asset_deleted',
        providerResult: job.providerResult,
      }).catch(() => {});
    }

    // 4. Exclusive Thumbnail Cleanup (retain if shared or ownership unclear)
    const thumbUrl = videoDoc.fields.thumbnailUrl?.stringValue || '';
    const creatorId =
      videoDoc.fields.creatorId?.stringValue ||
      assetDoc.fields.creatorId?.stringValue ||
      sqlMedia?.creatorId ||
      '';
    if (thumbUrl) {
      const thumbCheck = await verifyExclusiveLocalThumbnail({
        thumbnailsDir: THUMBNAILS_DIR,
        thumbUrl,
        excludeVideoId: videoId,
        expectedCreatorId: creatorId,
        projectId: firebaseConfig.projectId,
        databaseId: firebaseConfig.firestoreDatabaseId,
        bearerToken,
      });

      if (thumbCheck.safeToDelete) {
        try {
          const fileStatus = deleteFileIfExists(thumbCheck.resolvedPath);
          let sqlThumbDeleted = 0;
          if (isSqlConfigured()) {
            const sqlRes = await deleteThumbnailAssetSql(thumbCheck.sqlThumbKey);
            sqlThumbDeleted = sqlRes.deletedCount;
          }
          job.thumbnailResult =
            fileStatus === 'deleted' || sqlThumbDeleted > 0
              ? 'deleted'
              : 'already_missing';
        } catch {
          job.thumbnailResult = 'retained_cleanup_error';
        }
      } else {
        job.thumbnailResult = thumbCheck.reason;
      }
    }

    // 5. Delete Firestore video_assets/{videoId} & videos/{videoId} (404-safe for retry)
    try {
      const [assetDel, videoDel] = await Promise.all([
        firestoreDeleteDocument(
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          'video_assets',
          videoId,
          bearerToken
        ),
        firestoreDeleteDocument(
          firebaseConfig.projectId,
          firebaseConfig.firestoreDatabaseId,
          'videos',
          videoId,
          bearerToken
        ),
      ]);
      blockedVideoStatuses.set(videoId, 'deleted');
      job.firestoreResult =
        assetDel.alreadyMissing && videoDel.alreadyMissing
          ? 'already_missing'
          : 'deleted';
      job.status = 'metadata_deleted';
      await patchDeletionJob(operationId, {
        status: job.status,
        firestoreResult: job.firestoreResult,
        thumbnailResult: job.thumbnailResult,
      });
    } catch (err) {
      const safeMsg =
        err instanceof Error
          ? err.message
          : 'Failed to delete Firestore video metadata.';
      job.status = 'asset_deleted';
      job.errorCode = 'FIRESTORE_DELETE_FAILED';
      job.errorMessage = safeMsg.slice(0, 280);
      await patchDeletionJob(operationId, {
        status: 'asset_deleted',
        firestoreResult: 'failed',
        thumbnailResult: job.thumbnailResult,
        errorCode: job.errorCode,
        errorMessage: job.errorMessage,
      }).catch(() => {});
      return {
        ok: false,
        status: 502,
        error: safeMsg,
        code: 'FIRESTORE_DELETE_FAILED',
        job,
      };
    }

    // 6. Delete PostgreSQL / Ledger creator_media mapping ONLY (financial tables preserved)
    try {
      const sqlCleanup = await removeStoredMediaBinding(videoId);
      job.sqlResult =
        sqlCleanup.deletedCount > 0 ? 'deleted' : 'already_missing';
      job.status = 'completed';
      job.completedAt = new Date().toISOString();
      job.errorCode = null;
      job.errorMessage = null;
      await patchDeletionJob(operationId, {
        status: 'completed',
        sqlResult: job.sqlResult,
        completedAt: job.completedAt,
        errorCode: null,
        errorMessage: null,
      });
    } catch (err) {
      const safeMsg =
        err instanceof Error
          ? err.message
          : 'Failed to remove creator_media mapping.';
      job.status = 'metadata_deleted';
      job.errorCode = 'SQL_CLEANUP_FAILED';
      job.errorMessage = safeMsg.slice(0, 280);
      await patchDeletionJob(operationId, {
        status: 'metadata_deleted',
        sqlResult: 'failed',
        errorCode: job.errorCode,
        errorMessage: job.errorMessage,
      }).catch(() => {});
      return {
        ok: false,
        status: 502,
        error: safeMsg,
        code: 'SQL_CLEANUP_FAILED',
        job,
      };
    }

    return {
      ok: true,
      job,
      preservedFinancialRecords: true,
    };
  };

  app.delete('/api/admin/videos/:videoId', requireAdmin, async (req: AuthedRequest, res) => {
    const videoId = req.params.videoId;
    const body = (req.body || {}) as { confirmationText?: unknown };
    const headerConf = req.headers['x-delete-confirmation'];
    const rawConfirmation =
      typeof body.confirmationText === 'string'
        ? body.confirmationText.trim()
        : typeof headerConf === 'string'
        ? headerConf.trim()
        : '';

    const outcome = await performPermanentVideoDelete({
      videoId,
      adminUid: req.user!.uid,
      bearerToken: req.user!.rawIdToken,
      confirmationMode: 'exact_title',
      confirmationText: rawConfirmation,
    });

    if (!outcome.ok) {
      res.status(outcome.status).json({
        error: outcome.error,
        ...(outcome.code ? { code: outcome.code } : {}),
        ...(outcome.job ? { job: outcome.job } : {}),
      });
      return;
    }

    res.json(outcome);
  });

  app.post('/api/admin/videos/bulk-delete', requireAdmin, async (req: AuthedRequest, res) => {
    const body = (req.body || {}) as {
      videoIds?: unknown;
      confirmationPhrase?: unknown;
    };

    if (!Array.isArray(body.videoIds) || body.videoIds.length === 0) {
      res.status(400).json({ error: 'Pilih minimal satu video untuk dihapus permanen.' });
      return;
    }

    const uniqueIds = Array.from(
      new Set(
        body.videoIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean)
      )
    );

    if (uniqueIds.length === 0 || uniqueIds.length > 50) {
      res.status(400).json({
        error: 'Jumlah video untuk penghapusan massal harus antara 1 sampai 50 video.',
      });
      return;
    }

    for (const id of uniqueIds) {
      if (!isValidSafeId(id)) {
        res.status(400).json({ error: `Invalid videoId in selection: ${id}` });
        return;
      }
    }

    const rawPhrase =
      typeof body.confirmationPhrase === 'string'
        ? body.confirmationPhrase.trim().toUpperCase().replace(/\s+/g, ' ')
        : '';
    const expectedIdPhrase = `HAPUS ${uniqueIds.length} VIDEO`;
    const expectedEnPhrase = `DELETE ${uniqueIds.length} VIDEOS`;
    const expectedEnSingular = `DELETE ${uniqueIds.length} VIDEO`;

    if (
      rawPhrase !== expectedIdPhrase &&
      rawPhrase !== expectedEnPhrase &&
      rawPhrase !== expectedEnSingular
    ) {
      res.status(400).json({
        error: `Konfirmasi penghapusan massal tidak cocok. Ketik "${expectedIdPhrase}" untuk melanjutkan.`,
        code: 'BULK_CONFIRMATION_MISMATCH',
      });
      return;
    }

    const results: Array<{
      videoId: string;
      ok: boolean;
      error?: string;
      code?: string;
      job?: VideoDeletionJobRecord;
    }> = [];

    let deletedCount = 0;
    let failedCount = 0;

    for (const videoId of uniqueIds) {
      const outcome = await performPermanentVideoDelete({
        videoId,
        adminUid: req.user!.uid,
        bearerToken: req.user!.rawIdToken,
        confirmationMode: 'bulk_verified',
      });

      if (outcome.ok) {
        deletedCount += 1;
        results.push({ videoId, ok: true, job: outcome.job });
      } else {
        failedCount += 1;
        results.push({
          videoId,
          ok: false,
          error: outcome.error,
          code: outcome.code,
          job: outcome.job,
        });
      }
    }

    res.json({
      ok: deletedCount > 0 || failedCount === 0,
      total: uniqueIds.length,
      deletedCount,
      failedCount,
      preservedFinancialRecords: true,
      results,
    });
  });

  return app;
}
