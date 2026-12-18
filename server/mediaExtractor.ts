import {
  extractArchiveOrgInfo,
  extractInstagramPostInfo,
  extractStreamableId,
  extractTikTokVideoInfo,
  extractVimeoVideoRef,
  extractXPostInfo,
  extractGoogleDriveFileInfo,
  inferDirectFormatFromUrl,
} from '../src/services/videoImport/adapters.ts';
import { detectVideoSourceFromInput } from '../src/services/videoImport/registry.ts';
import { parseStrictHttpsUrl } from '../src/services/videoImport/urlGuards.ts';
import { extractFacebookVideoUrl } from '../src/utils/facebook.ts';
import { extractYouTubeEmbedTarget, getYouTubeThumbnailUrl } from '../src/utils/youtube.ts';
import {
  assertPublicRoutableTarget,
  decodeHtmlEntities,
  extractHtmlVideoMetadataAndCandidates,
  inspectUniversalVideoLink,
  readCappedTextSnippet,
  safePublicFetch,
} from './videoInspector.ts';

export interface ExtractedDownloadVariant {
  id: string;
  label: string;
  quality: string;
  format: 'mp4' | 'webm' | 'mov' | 'm4v' | 'mkv' | 'unknown';
  mimeType: string;
  directUrl?: string;
  localFileRef?: string;
  sizeBytes?: number;
  recommended?: boolean;
}

export interface MediaExtractionOutcome {
  ok: boolean;
  provider: string;
  platformLabel: string;
  title: string;
  author?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  canonicalUrl: string;
  variants: ExtractedDownloadVariant[];
  errorCode?: string;
  messageId: string;
  messageEn: string;
}

const MAX_EXTRACTION_HTML_BYTES = 512 * 1024;
const MAX_EXTRACTION_JSON_BYTES = 256 * 1024;

function cleanMediaCandidateUrl(raw: string, baseUrl: string): string | null {
  const decoded = decodeHtmlEntities(raw.trim())
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .trim();
  if (!decoded || decoded.startsWith('data:') || decoded.startsWith('blob:')) {
    return null;
  }
  try {
    const abs = new URL(decoded, baseUrl).toString();
    const guard = parseStrictHttpsUrl(abs, {
      allowBareHostname: false,
      allowLocalHttp: false,
    });
    return guard.ok ? guard.url.toString() : null;
  } catch {
    return null;
  }
}

function inferDownloadFormatFromUrlOrMime(
  urlStr: string,
  mimeType?: string
): { format: ExtractedDownloadVariant['format']; mime: string } {
  const lowerMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (lowerMime === 'video/webm') return { format: 'webm', mime: 'video/webm' };
  if (lowerMime === 'video/quicktime') return { format: 'mov', mime: 'video/quicktime' };
  if (lowerMime === 'video/x-matroska') return { format: 'mkv', mime: 'video/x-matroska' };
  if (lowerMime === 'video/mp4') return { format: 'mp4', mime: 'video/mp4' };

  try {
    const parsed = new URL(urlStr);
    const p = parsed.pathname.toLowerCase();
    if (p.endsWith('.webm')) return { format: 'webm', mime: 'video/webm' };
    if (p.endsWith('.mov')) return { format: 'mov', mime: 'video/quicktime' };
    if (p.endsWith('.m4v')) return { format: 'm4v', mime: 'video/mp4' };
    if (p.endsWith('.mkv')) return { format: 'mkv', mime: 'video/x-matroska' };
    if (p.endsWith('.mp4')) return { format: 'mp4', mime: 'video/mp4' };
  } catch {
    // fallback
  }
  return { format: 'mp4', mime: lowerMime || 'video/mp4' };
}

function dedupeVariants(variants: ExtractedDownloadVariant[]): ExtractedDownloadVariant[] {
  const seen = new Set<string>();
  const out: ExtractedDownloadVariant[] = [];
  for (const v of variants) {
    const key = v.directUrl || v.localFileRef || v.id;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  if (out.length > 0 && !out.some((v) => v.recommended)) {
    out[0].recommended = true;
  }
  return out;
}

async function probeVariantReachability(
  urlStr: string,
  referer?: string
): Promise<{ alive: boolean; sizeBytes?: number }> {
  try {
    const { response } = await safePublicFetch(urlStr, {
      method: 'GET',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'video/*,application/octet-stream;q=0.9,*/*;q=0.5',
        Range: 'bytes=0-0',
        ...(referer ? { Referer: referer } : {}),
      },
      timeoutMs: 2600,
      maxRedirectHops: 4,
    });
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    const cr = response.headers.get('content-range') || '';
    const cl = Number(response.headers.get('content-length') || 0);
    await response.body?.cancel().catch(() => {});

    if (!response.ok || ct.startsWith('text/html')) {
      return { alive: false };
    }

    let totalBytes: number | undefined;
    const rangeMatch = /bytes\s+\d+-\d+\/(\d+)/i.exec(cr);
    if (rangeMatch && Number(rangeMatch[1]) > 0) {
      totalBytes = Number(rangeMatch[1]);
    } else if (response.status === 200 && Number.isFinite(cl) && cl > 0) {
      totalBytes = cl;
    }

    // Reject obvious dummy/stub payloads (e.g. 20-byte CDN placeholder)
    if (typeof totalBytes === 'number' && totalBytes > 0 && totalBytes < 1024) {
      return { alive: false };
    }

    return { alive: true, sizeBytes: totalBytes };
  } catch {
    // On timeout/transient network glitch, keep variant so user can still attempt download
    return { alive: true };
  }
}

async function enrichAndVerifyVariants(
  variants: ExtractedDownloadVariant[],
  referer?: string
): Promise<ExtractedDownloadVariant[]> {
  if (variants.length === 0) return [];
  const headTargets = variants.slice(0, 4);
  const tail = variants.slice(4);
  const checks = await Promise.all(
    headTargets.map(async (v) => {
      if (!v.directUrl) return { variant: v, keep: true };
      const probe = await probeVariantReachability(v.directUrl, referer);
      if (!probe.alive) {
        return { variant: v, keep: false };
      }
      return {
        variant: {
          ...v,
          sizeBytes: probe.sizeBytes ?? v.sizeBytes,
        },
        keep: true,
      };
    })
  );

  const verified = checks.filter((c) => c.keep).map((c) => c.variant);
  const combined = verified.length > 0 ? [...verified, ...tail] : variants;
  if (combined.length > 0 && !combined.some((v) => v.recommended)) {
    combined[0].recommended = true;
  }
  return combined;
}

function parseJsonEscapedString(rawSlice: string): string | null {
  try {
    return JSON.parse(`"${rawSlice}"`) as string;
  } catch {
    return null;
  }
}

function extractRegexHttpsMatches(
  text: string,
  patterns: RegExp[],
  baseUrl: string
): string[] {
  const results: string[] = [];
  for (const rx of patterns) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      const raw = m[1];
      if (!raw) continue;
      const decoded = parseJsonEscapedString(raw) ?? raw;
      const safe = cleanMediaCandidateUrl(decoded, baseUrl);
      if (safe) results.push(safe);
    }
  }
  return Array.from(new Set(results));
}

const MAX_FACEBOOK_HTML_BYTES = 2_500 * 1024;

function isAllowedFacebookMediaHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return (
      host.endsWith('.fbcdn.net') ||
      host.endsWith('.facebook.com') ||
      host.endsWith('.fbsbx.com')
    );
  } catch {
    return false;
  }
}

function discoverConcreteFacebookUrl(html: string, currentUrl: string): string | null {
  try {
    const parsedCurrent = new URL(currentUrl);
    if (parsedCurrent.pathname.startsWith('/login')) {
      const nextParam = parsedCurrent.searchParams.get('next');
      if (nextParam) {
        const nextFb = extractFacebookVideoUrl(nextParam);
        if (nextFb && !nextFb.includes('/share/')) return nextFb;
      }
    }
  } catch {
    // ignore
  }

  const candidateUrls: string[] = [];
  const rxList = [
    /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s;]+)/gi,
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/gi,
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/gi,
    /"(?:canonical_url|permalink_url|shareable_url|url)"\s*:\s*"(https:[^"]*facebook\.com[^"]+)"/gi,
    /href=["'](https:\/\/(?:www|m)\.facebook\.com\/(?:reel\/[a-zA-Z0-9_-]+|watch\/?\?v=[0-9]+|[^"']+\/videos\/[0-9]+))["']/gi,
  ];
  for (const rx of rxList) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(html)) !== null) {
      const raw = parseJsonEscapedString(m[1]) ?? decodeHtmlEntities(m[1]);
      const normalized = extractFacebookVideoUrl(raw);
      if (normalized && !normalized.includes('/share/') && !normalized.includes('fb.watch')) {
        candidateUrls.push(normalized);
      }
    }
  }

  if (candidateUrls.length > 0) {
    return candidateUrls[0];
  }

  const vidMatch =
    /"(?:video_id|videoId|share_fbid|story_fbid)"\s*:\s*"([0-9]{8,25})"/.exec(html) ||
    /"(?:media_id|target_id)"\s*:\s*"([0-9]{8,25})"/.exec(html) ||
    /\/videos\/([0-9]{8,25})\b/.exec(html);
  if (vidMatch?.[1]) {
    return `https://www.facebook.com/watch/?v=${vidMatch[1]}`;
  }

  return null;
}

function extractFacebookStreamsFromHtml(
  html: string,
  baseUrl: string
): { hd: string[]; sd: string[] } {
  const hd = extractRegexHttpsMatches(
    html,
    [
      /"hd_src_no_ratelimit"\s*:\s*"(https:[^"]+)"/g,
      /"hd_src"\s*:\s*"(https:[^"]+)"/g,
      /"browser_native_hd_url"\s*:\s*"(https:[^"]+)"/g,
      /"playable_url_quality_hd"\s*:\s*"(https:[^"]+)"/g,
      /"progressive_url"\s*:\s*"(https:[^"]+)"[^}]{0,240}?"quality"\s*:\s*"HD"/g,
      /"quality"\s*:\s*"HD"[^}]{0,240}?"progressive_url"\s*:\s*"(https:[^"]+)"/g,
      /\bhd_src\s*:\s*"(https:[^"]+)"/g,
    ],
    baseUrl
  ).filter(isAllowedFacebookMediaHost);

  const sdRaw = extractRegexHttpsMatches(
    html,
    [
      /"sd_src_no_ratelimit"\s*:\s*"(https:[^"]+)"/g,
      /"sd_src"\s*:\s*"(https:[^"]+)"/g,
      /"browser_native_sd_url"\s*:\s*"(https:[^"]+)"/g,
      /"playable_url"\s*:\s*"(https:[^"]+)"/g,
      /"progressive_url"\s*:\s*"(https:[^"]+)"[^}]{0,240}?"quality"\s*:\s*"SD"/g,
      /"quality"\s*:\s*"SD"[^}]{0,240}?"progressive_url"\s*:\s*"(https:[^"]+)"/g,
      /\bsd_src\s*:\s*"(https:[^"]+)"/g,
      /<meta[^>]+property=["']og:video(?::url|:secure_url)?["'][^>]+content=["'](https:[^"']+)["']/gi,
    ],
    baseUrl
  ).filter(isAllowedFacebookMediaHost);

  // Also check /video_redirect/?src=... on mobile responses
  const redirRx = /\/video_redirect\/\?src=([^"&\s<>]+)/gi;
  let rm: RegExpExecArray | null;
  while ((rm = redirRx.exec(html)) !== null) {
    try {
      const decoded = decodeURIComponent(rm[1]);
      const safe = cleanMediaCandidateUrl(decoded, baseUrl);
      if (safe && isAllowedFacebookMediaHost(safe)) {
        sdRaw.push(safe);
      }
    } catch {
      // ignore malformed redirect param
    }
  }

  return {
    hd: Array.from(new Set(hd)),
    sd: Array.from(new Set(sdRaw)),
  };
}

async function extractFacebookVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const canonical = extractFacebookVideoUrl(rawUrl) || rawUrl;
  let resolvedUrl = canonical;

  const collectedHd: string[] = [];
  const collectedSd: string[] = [];
  let bestTitle: string | undefined;
  let bestThumb: string | undefined;

  const absorbHtml = (html: string, sourceUrl: string) => {
    const streams = extractFacebookStreamsFromHtml(html, sourceUrl);
    collectedHd.push(...streams.hd);
    collectedSd.push(...streams.sd);
    const meta = extractHtmlVideoMetadataAndCandidates(html, sourceUrl);
    if (
      meta.title &&
      meta.title.toLowerCase() !== 'facebook' &&
      !meta.title.toLowerCase().includes('log in or sign up')
    ) {
      bestTitle = bestTitle || meta.title;
    }
    if (!bestThumb && meta.thumbnailUrl) {
      bestThumb = meta.thumbnailUrl;
    }
  };

  try {
    // Stage 1: Fetch original / share URL with full browser navigation headers & 2.5MB cap
    const desktopHeaders: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
    };

    try {
      const probe = await safePublicFetch(canonical, {
        method: 'GET',
        headers: desktopHeaders,
        timeoutMs: 8500,
      });
      if (probe.finalUrl) {
        const fbFinal = extractFacebookVideoUrl(probe.finalUrl);
        if (fbFinal && !fbFinal.includes('/share/')) {
          resolvedUrl = fbFinal;
        }
      }
      const pageHtml = (await readCappedTextSnippet(probe.response, MAX_FACEBOOK_HTML_BYTES)).text;
      const discovered = discoverConcreteFacebookUrl(pageHtml, probe.finalUrl || canonical);
      if (discovered) {
        resolvedUrl = discovered;
      }
      absorbHtml(pageHtml, resolvedUrl);
    } catch {
      // Continue to plugin & crawler stages
    }

    // Stage 2: Probe plugins/video.php (works cleanly for concrete /watch /reel /videos URLs)
    if (collectedHd.length === 0 && !resolvedUrl.includes('/share/')) {
      try {
        const pluginUrl = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
          resolvedUrl
        )}&show_text=false&autoplay=true`;
        const pluginRes = await safePublicFetch(pluginUrl, {
          method: 'GET',
          headers: desktopHeaders,
          timeoutMs: 7000,
        });
        if (pluginRes.response.ok) {
          const pluginHtml = (
            await readCappedTextSnippet(pluginRes.response, MAX_FACEBOOK_HTML_BYTES)
          ).text;
          absorbHtml(pluginHtml, pluginUrl);
        }
      } catch {
        // Continue to Stage 3
      }
    }

    // Stage 3: Probe with facebookexternalhit/1.1 (Facebook crawler UA resolves shortlinks & returns SSR JSON)
    if (collectedHd.length === 0 || collectedSd.length === 0) {
      const crawlerTargets = Array.from(new Set([resolvedUrl, canonical]));
      for (const target of crawlerTargets) {
        try {
          const extRes = await safePublicFetch(target, {
            method: 'GET',
            headers: {
              'User-Agent':
                'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'en-US,en;q=0.9',
            },
            timeoutMs: 7500,
          });
          const extFinalFb = extractFacebookVideoUrl(extRes.finalUrl);
          if (extFinalFb && !extFinalFb.includes('/share/')) {
            resolvedUrl = extFinalFb;
          }
          const extHtml = (
            await readCappedTextSnippet(extRes.response, MAX_FACEBOOK_HTML_BYTES)
          ).text;
          const discoveredFromExt = discoverConcreteFacebookUrl(
            extHtml,
            extRes.finalUrl || target
          );
          if (discoveredFromExt) {
            resolvedUrl = discoveredFromExt;
          }
          absorbHtml(extHtml, resolvedUrl);
          if (collectedHd.length > 0 && collectedSd.length > 0) break;
        } catch {
          // try next target
        }
      }

      // If Stage 3 discovered a concrete URL we hadn't tried in plugins/video.php yet, try it once now
      if (
        collectedHd.length === 0 &&
        collectedSd.length === 0 &&
        !resolvedUrl.includes('/share/') &&
        !resolvedUrl.includes('fb.watch')
      ) {
        try {
          const pluginUrl = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
            resolvedUrl
          )}&show_text=false&autoplay=true`;
          const pluginRes = await safePublicFetch(pluginUrl, {
            method: 'GET',
            headers: desktopHeaders,
            timeoutMs: 6500,
          });
          if (pluginRes.response.ok) {
            const pluginHtml = (
              await readCappedTextSnippet(pluginRes.response, MAX_FACEBOOK_HTML_BYTES)
            ).text;
            absorbHtml(pluginHtml, pluginUrl);
          }
        } catch {
          // Done
        }
      }
    }

    const hdCandidates = Array.from(new Set(collectedHd));
    const sdCandidates = Array.from(new Set(collectedSd));

    let chosenHdUrl: string | undefined = hdCandidates[0];
    let chosenHdSize: number | undefined;
    if (hdCandidates.length > 0) {
      for (const cand of hdCandidates.slice(0, 3)) {
        const probe = await probeVariantReachability(cand, 'https://www.facebook.com/');
        if (probe.alive) {
          chosenHdUrl = cand;
          chosenHdSize = probe.sizeBytes;
          break;
        }
      }
    }

    let chosenSdUrl: string | undefined = sdCandidates[0];
    let chosenSdSize: number | undefined;
    if (sdCandidates.length > 0) {
      const sdProbe = await probeVariantReachability(sdCandidates[0], 'https://www.facebook.com/');
      if (sdProbe.alive) {
        chosenSdSize = sdProbe.sizeBytes;
      } else if (sdCandidates[1]) {
        chosenSdUrl = sdCandidates[1];
      }
    }

    const variants: ExtractedDownloadVariant[] = [];
    if (chosenHdUrl) {
      variants.push({
        id: 'fb-hd',
        label: 'Facebook Video HD (MP4)',
        quality: 'HD 720p/1080p',
        format: 'mp4',
        mimeType: 'video/mp4',
        directUrl: chosenHdUrl,
        sizeBytes: chosenHdSize,
        recommended: true,
      });
    }
    if (chosenSdUrl) {
      variants.push({
        id: 'fb-sd',
        label: 'Facebook Video SD (MP4)',
        quality: 'SD 480p/360p',
        format: 'mp4',
        mimeType: 'video/mp4',
        directUrl: chosenSdUrl,
        sizeBytes: chosenSdSize,
        recommended: variants.length === 0,
      });
    }

    const deduped = dedupeVariants(variants);
    if (deduped.length > 0) {
      return {
        ok: true,
        provider: 'facebook',
        platformLabel: 'Facebook',
        title: bestTitle || 'Video Facebook',
        thumbnailUrl: bestThumb,
        canonicalUrl: resolvedUrl,
        variants: deduped,
        messageId: `${deduped.length} kualitas video Facebook berhasil diekstrak dan siap disimpan ke perangkat.`,
        messageEn: `${deduped.length} Facebook video download option(s) ready to save to your device.`,
      };
    }

    const isShortShare = resolvedUrl.includes('/share/') || resolvedUrl.includes('fb.watch');
    return {
      ok: false,
      provider: 'facebook',
      platformLabel: 'Facebook',
      title: bestTitle || 'Video Facebook',
      thumbnailUrl: bestThumb,
      canonicalUrl: resolvedUrl,
      variants: [],
      errorCode: 'FACEBOOK_PRIVATE_OR_LOGIN_REQUIRED',
      messageId: isShortShare
        ? 'Tautan singkat Facebook (/share/ atau fb.watch) dibatasi oleh Facebook pada IP server cloud atau videonya privat. Buka video di Facebook lalu salin tautan lengkap (facebook.com/reel/... atau facebook.com/watch/?v=...) dan pastikan postingan bersifat Publik.'
        : 'Video Facebook tidak menyediakan stream MP4 publik (kemungkinan video privat, grup tertutup, atau dibatasi Meta pada IP server cloud). Pastikan postingan diatur ke Publik.',
      messageEn: isShortShare
        ? 'Facebook blocked redirecting this short share link (/share/ or fb.watch) from the cloud server, or the post is private. Open the video in your browser and copy the full facebook.com/reel/... or facebook.com/watch/?v=... URL.'
        : 'No public Facebook MP4 stream found (post may be private, restricted, or blocked on cloud server IPs).',
    };
  } catch (err) {
    return {
      ok: false,
      provider: 'facebook',
      platformLabel: 'Facebook',
      title: 'Video Facebook',
      canonicalUrl: resolvedUrl,
      variants: [],
      errorCode: 'FACEBOOK_EXTRACT_FAILED',
      messageId:
        err instanceof Error
          ? `Gagal mengambil stream Facebook: ${err.message}`
          : 'Gagal mengambil stream Facebook.',
      messageEn:
        err instanceof Error
          ? `Failed to extract Facebook video: ${err.message}`
          : 'Failed to extract Facebook video.',
    };
  }
}

async function extractInstagramVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const ig = extractInstagramPostInfo(rawUrl);
  if (!ig) {
    return {
      ok: false,
      provider: 'instagram',
      platformLabel: 'Instagram',
      title: 'Video Instagram',
      canonicalUrl: rawUrl,
      variants: [],
      errorCode: 'INVALID_INSTAGRAM_URL',
      messageId: 'Tautan Instagram tidak valid. Gunakan link Reels, Post (/p/), atau IGTV (/tv/).',
      messageEn: 'Invalid Instagram URL. Use a Reels, Post (/p/), or IGTV (/tv/) link.',
    };
  }

  const probeUrls = [
    `https://www.instagram.com/${ig.kind}/${ig.shortcode}/embed/captioned/`,
    `https://www.instagram.com/${ig.kind}/${ig.shortcode}/embed/`,
    ig.canonicalUrl,
  ];

  let bestTitle = `Instagram ${ig.kind === 'reel' ? 'Reels' : 'Video'} (${ig.shortcode})`;
  let bestThumb: string | undefined;
  const candidateUrls: string[] = [];

  for (const target of probeUrls) {
    try {
      const { response, finalUrl } = await safePublicFetch(target, {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        timeoutMs: 6500,
      });
      if (!response.ok) continue;
      const html = (await readCappedTextSnippet(response, MAX_EXTRACTION_HTML_BYTES)).text;
      const meta = extractHtmlVideoMetadataAndCandidates(html, finalUrl);
      if (meta.title && !meta.title.toLowerCase().includes('instagram')) {
        bestTitle = meta.title;
      }
      if (!bestThumb && meta.thumbnailUrl) {
        bestThumb = meta.thumbnailUrl;
      }

      for (const direct of meta.directUrls) {
        if (/\.(?:mp4|m4v|webm)(?:[?#]|$)/i.test(direct) || direct.includes('cdninstagram.com')) {
          candidateUrls.push(direct);
        }
      }

      const jsonMatches = extractRegexHttpsMatches(
        html,
        [
          /"video_url"\s*:\s*"(https:[^"]+)"/g,
          /"playable_url_quality_hd"\s*:\s*"(https:[^"]+)"/g,
          /"playable_url"\s*:\s*"(https:[^"]+)"/g,
          /"contentUrl"\s*:\s*"(https:[^"]+)"/g,
        ],
        finalUrl
      );
      candidateUrls.push(...jsonMatches);

      if (!bestThumb) {
        const thumbMatches = extractRegexHttpsMatches(
          html,
          [/"display_url"\s*:\s*"(https:[^"]+)"/g, /"thumbnail_src"\s*:\s*"(https:[^"]+)"/g],
          finalUrl
        );
        if (thumbMatches[0]) bestThumb = thumbMatches[0];
      }

      if (candidateUrls.length > 0) break;
    } catch {
      // try next endpoint
    }
  }

  const uniqueUrls = Array.from(new Set(candidateUrls)).filter((u) => {
    try {
      const host = new URL(u).hostname.toLowerCase();
      return (
        host.includes('cdninstagram.com') ||
        host.includes('fbcdn.net') ||
        /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(u)
      );
    } catch {
      return false;
    }
  });

  if (uniqueUrls.length > 0) {
    const variants: ExtractedDownloadVariant[] = uniqueUrls.slice(0, 3).map((u, idx) => {
      const { format, mime } = inferDownloadFormatFromUrlOrMime(u);
      return {
        id: `ig-${idx}`,
        label: idx === 0 ? 'Instagram Video Utama (MP4)' : `Instagram Alternatif #${idx + 1}`,
        quality: idx === 0 ? 'Original HD' : 'Alternatif',
        format,
        mimeType: mime,
        directUrl: u,
        recommended: idx === 0,
      };
    });

    return {
      ok: true,
      provider: 'instagram',
      platformLabel: 'Instagram',
      title: bestTitle,
      thumbnailUrl: bestThumb,
      canonicalUrl: ig.canonicalUrl,
      variants,
      messageId: 'Video Instagram berhasil diekstrak dan siap diunduh ke perangkat.',
      messageEn: 'Instagram video extracted and ready to save to your device.',
    };
  }

  return {
    ok: false,
    provider: 'instagram',
    platformLabel: 'Instagram',
    title: bestTitle,
    thumbnailUrl: bestThumb,
    canonicalUrl: ig.canonicalUrl,
    variants: [],
    errorCode: 'INSTAGRAM_RESTRICTED_OR_PHOTO',
    messageId:
      'Stream MP4 Instagram tidak tersedia secara publik (postingan mungkin privat, hanya berupa foto/carousel gambar, atau dibatasi Instagram untuk IP server).',
    messageEn:
      'Public Instagram MP4 stream unavailable (post may be private, photo-only, or rate-limited by Instagram).',
  };
}

function computeTwitterSyndicationToken(statusId: string): string {
  return ((Number(statusId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function parseTwitterResolutionFromUrl(urlStr: string): string {
  const m = /\/(\d{2,4})x(\d{2,4})\//.exec(urlStr);
  return m ? `${m[1]}x${m[2]}` : 'MP4';
}

async function extractXVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const xInfo = extractXPostInfo(rawUrl);
  if (!xInfo) {
    return {
      ok: false,
      provider: 'x',
      platformLabel: 'X (Twitter)',
      title: 'Video X',
      canonicalUrl: rawUrl,
      variants: [],
      errorCode: 'INVALID_X_URL',
      messageId: 'Tautan X (Twitter) tidak valid. Gunakan link postingan dengan /status/ID.',
      messageEn: 'Invalid X (Twitter) status URL.',
    };
  }

  let title = `Postingan X (${xInfo.statusId})`;
  let author: string | undefined;
  let thumbnailUrl: string | undefined;
  const variants: ExtractedDownloadVariant[] = [];

  // 1. Primary: Official Twitter/X public CDN syndication endpoint
  try {
    const token = computeTwitterSyndicationToken(xInfo.statusId);
    const synUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(
      xInfo.statusId
    )}&lang=en&token=${encodeURIComponent(token)}`;
    const { response } = await safePublicFetch(synUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 6000,
    });

    if (response.ok) {
      const jsonText = (await readCappedTextSnippet(response, MAX_EXTRACTION_JSON_BYTES)).text;
      const data = JSON.parse(jsonText) as {
        text?: string;
        user?: { name?: string; screen_name?: string };
        video?: {
          poster?: string;
          durationMs?: number;
          variants?: Array<{ type?: string; src?: string }>;
        };
        mediaDetails?: Array<{
          type?: string;
          media_url_https?: string;
          video_info?: {
            duration_millis?: number;
            variants?: Array<{ bitrate?: number; content_type?: string; url?: string }>;
          };
        }>;
      };

      if (typeof data.text === 'string' && data.text.trim()) {
        title = data.text.replace(/\s+/g, ' ').trim().slice(0, 140);
      }
      if (data.user?.screen_name) {
        author = `@${data.user.screen_name}`;
      }
      if (typeof data.video?.poster === 'string' && data.video.poster.startsWith('https://')) {
        thumbnailUrl = data.video.poster;
      }

      const rawMp4s: Array<{ url: string; bitrate: number }> = [];
      for (const v of data.video?.variants || []) {
        if (v.type === 'video/mp4' && typeof v.src === 'string') {
          const safe = cleanMediaCandidateUrl(v.src, synUrl);
          if (safe) rawMp4s.push({ url: safe, bitrate: 0 });
        }
      }
      for (const m of data.mediaDetails || []) {
        if (!thumbnailUrl && typeof m.media_url_https === 'string' && m.media_url_https.startsWith('https://')) {
          thumbnailUrl = m.media_url_https;
        }
        for (const v of m.video_info?.variants || []) {
          if (v.content_type === 'video/mp4' && typeof v.url === 'string') {
            const safe = cleanMediaCandidateUrl(v.url, synUrl);
            if (safe) rawMp4s.push({ url: safe, bitrate: v.bitrate ?? 0 });
          }
        }
      }

      rawMp4s.sort((a, b) => b.bitrate - a.bitrate);
      rawMp4s.forEach((entry, idx) => {
        const resLabel = parseTwitterResolutionFromUrl(entry.url);
        variants.push({
          id: `x-syn-${idx}`,
          label: `Video X ${resLabel} (MP4)`,
          quality: resLabel,
          format: 'mp4',
          mimeType: 'video/mp4',
          directUrl: entry.url,
          recommended: idx === 0,
        });
      });
    }
  } catch {
    // Fall through to mirror endpoints
  }

  // 2. Fallback: fxtwitter / vxtwitter public JSON API
  if (variants.length === 0) {
    const fallbackApis = [
      `https://api.fxtwitter.com/i/status/${encodeURIComponent(xInfo.statusId)}`,
      `https://api.vxtwitter.com/i/status/${encodeURIComponent(xInfo.statusId)}`,
    ];
    for (const apiUrl of fallbackApis) {
      try {
        const { response } = await safePublicFetch(apiUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs: 3500,
        });
        if (!response.ok) continue;
        const jsonText = (await readCappedTextSnippet(response, MAX_EXTRACTION_JSON_BYTES)).text;
        const payload = JSON.parse(jsonText) as {
          tweet?: {
            text?: string;
            author?: { screen_name?: string };
            media?: {
              videos?: Array<{ url?: string; thumbnail_url?: string; width?: number; height?: number }>;
            };
          };
          text?: string;
          user_screen_name?: string;
          media_extended?: Array<{
            type?: string;
            url?: string;
            thumbnail_url?: string;
            size?: { width?: number; height?: number };
          }>;
        };

        const fxVideos = payload.tweet?.media?.videos || [];
        if (payload.tweet?.text) title = payload.tweet.text.slice(0, 140);
        if (payload.tweet?.author?.screen_name) author = `@${payload.tweet.author.screen_name}`;
        fxVideos.forEach((v, idx) => {
          if (!thumbnailUrl && v.thumbnail_url?.startsWith('https://')) thumbnailUrl = v.thumbnail_url;
          if (v.url) {
            const safe = cleanMediaCandidateUrl(v.url, apiUrl);
            if (safe) {
              const q = v.width && v.height ? `${v.width}x${v.height}` : 'HD MP4';
              variants.push({
                id: `x-fx-${idx}`,
                label: `Video X ${q} (MP4)`,
                quality: q,
                format: 'mp4',
                mimeType: 'video/mp4',
                directUrl: safe,
                recommended: idx === 0,
              });
            }
          }
        });

        const vxMedia = payload.media_extended || [];
        if (payload.text) title = payload.text.slice(0, 140);
        if (payload.user_screen_name) author = `@${payload.user_screen_name}`;
        vxMedia.forEach((m, idx) => {
          if (!thumbnailUrl && m.thumbnail_url?.startsWith('https://')) thumbnailUrl = m.thumbnail_url;
          if ((m.type === 'video' || m.type === 'gif') && m.url) {
            const safe = cleanMediaCandidateUrl(m.url, apiUrl);
            if (safe) {
              const q =
                m.size?.width && m.size?.height ? `${m.size.width}x${m.size.height}` : 'HD MP4';
              variants.push({
                id: `x-vx-${idx}`,
                label: `Video X ${q} (MP4)`,
                quality: q,
                format: 'mp4',
                mimeType: 'video/mp4',
                directUrl: safe,
                recommended: idx === 0,
              });
            }
          }
        });

        if (variants.length > 0) break;
      } catch {
        // try next fallback
      }
    }
  }

  const deduped = dedupeVariants(variants);
  if (deduped.length > 0) {
    return {
      ok: true,
      provider: 'x',
      platformLabel: 'X (Twitter)',
      title,
      author,
      thumbnailUrl,
      canonicalUrl: xInfo.canonicalUrl,
      variants: deduped,
      messageId: `${deduped.length} resolusi MP4 dari X (Twitter) siap diunduh ke perangkat.`,
      messageEn: `${deduped.length} X (Twitter) MP4 option(s) ready to save to your device.`,
    };
  }

  return {
    ok: false,
    provider: 'x',
    platformLabel: 'X (Twitter)',
    title,
    author,
    thumbnailUrl,
    canonicalUrl: xInfo.canonicalUrl,
    variants: [],
    errorCode: 'X_NO_VIDEO_OR_PROTECTED',
    messageId:
      'Postingan X tidak memiliki video MP4 publik, akun bersifat privat, atau media dibatasi oleh X.',
    messageEn:
      'No public MP4 video found in this X post (post may contain text/image only or belong to a protected account).',
  };
}

async function extractTikTokVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  let canonicalUrl = rawUrl;
  const parsedTt = extractTikTokVideoInfo(rawUrl);
  if (parsedTt) {
    canonicalUrl = parsedTt.canonicalUrl;
  }

  try {
    const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(canonicalUrl)}&hd=1`;
    const { response } = await safePublicFetch(apiUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 7000,
    });
    if (response.ok) {
      const text = (await readCappedTextSnippet(response, MAX_EXTRACTION_JSON_BYTES)).text;
      const json = JSON.parse(text) as {
        code?: number;
        msg?: string;
        data?: {
          title?: string;
          duration?: number;
          cover?: string;
          play?: string;
          hdplay?: string;
          wmplay?: string;
          size?: number;
          hd_size?: number;
          author?: { nickname?: string; unique_id?: string };
        };
      };
      if (json.code === 0 && json.data) {
        const d = json.data;
        const variants: ExtractedDownloadVariant[] = [];
        if (d.hdplay) {
          const safe = cleanMediaCandidateUrl(d.hdplay, 'https://www.tikwm.com');
          if (safe) {
            variants.push({
              id: 'tt-hd',
              label: 'TikTok HD Tanpa Watermark (MP4)',
              quality: 'HD No Watermark',
              format: 'mp4',
              mimeType: 'video/mp4',
              directUrl: safe,
              sizeBytes: typeof d.hd_size === 'number' ? d.hd_size : undefined,
              recommended: true,
            });
          }
        }
        if (d.play) {
          const safe = cleanMediaCandidateUrl(d.play, 'https://www.tikwm.com');
          if (safe) {
            variants.push({
              id: 'tt-sd',
              label: 'TikTok Standar Tanpa Watermark (MP4)',
              quality: 'No Watermark',
              format: 'mp4',
              mimeType: 'video/mp4',
              directUrl: safe,
              sizeBytes: typeof d.size === 'number' ? d.size : undefined,
              recommended: variants.length === 0,
            });
          }
        }
        if (d.wmplay) {
          const safe = cleanMediaCandidateUrl(d.wmplay, 'https://www.tikwm.com');
          if (safe) {
            variants.push({
              id: 'tt-wm',
              label: 'TikTok Original (Dengan Watermark)',
              quality: 'Watermark',
              format: 'mp4',
              mimeType: 'video/mp4',
              directUrl: safe,
            });
          }
        }

        const deduped = await enrichAndVerifyVariants(
          dedupeVariants(variants),
          'https://www.tiktok.com/'
        );
        if (deduped.length > 0) {
          const safeCover = d.cover
            ? cleanMediaCandidateUrl(d.cover, 'https://www.tikwm.com') ?? undefined
            : undefined;
          return {
            ok: true,
            provider: 'tiktok',
            platformLabel: 'TikTok',
            title: d.title?.trim() || 'Video TikTok',
            author: d.author?.nickname || d.author?.unique_id,
            thumbnailUrl: safeCover,
            durationSeconds: typeof d.duration === 'number' ? d.duration : undefined,
            canonicalUrl,
            variants: deduped,
            messageId: `${deduped.length} pilihan video TikTok siap diunduh ke perangkat.`,
            messageEn: `${deduped.length} TikTok download option(s) ready to save.`,
          };
        }
      }
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    provider: 'tiktok',
    platformLabel: 'TikTok',
    title: 'Video TikTok',
    canonicalUrl,
    variants: [],
    errorCode: 'TIKTOK_EXTRACT_UNAVAILABLE',
    messageId: 'Video TikTok tidak ditemukan, bersifat privat, atau sedang dibatasi.',
    messageEn: 'TikTok video unavailable, private, or temporarily rate-limited.',
  };
}

async function extractStreamableVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const stId = extractStreamableId(rawUrl);
  if (!stId) {
    return {
      ok: false,
      provider: 'streamable',
      platformLabel: 'Streamable',
      title: 'Video Streamable',
      canonicalUrl: rawUrl,
      variants: [],
      errorCode: 'INVALID_STREAMABLE_URL',
      messageId: 'Tautan Streamable tidak valid.',
      messageEn: 'Invalid Streamable URL.',
    };
  }

  const canonicalUrl = `https://streamable.com/${stId}`;
  try {
    const apiUrl = `https://api.streamable.com/videos/${encodeURIComponent(stId)}`;
    const { response } = await safePublicFetch(apiUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      return {
        ok: false,
        provider: 'streamable',
        platformLabel: 'Streamable',
        title: 'Video Streamable',
        canonicalUrl,
        variants: [],
        errorCode: 'STREAMABLE_NOT_FOUND',
        messageId: `Video Streamable tidak ditemukan (HTTP ${response.status}).`,
        messageEn: `Streamable video not found (HTTP ${response.status}).`,
      };
    }

    const text = (await readCappedTextSnippet(response, MAX_EXTRACTION_JSON_BYTES)).text;
    const data = JSON.parse(text) as {
      title?: string;
      thumbnail_url?: string;
      files?: Record<
        string,
        { url?: string; width?: number; height?: number; size?: number; duration?: number }
      >;
    };

    const variants: ExtractedDownloadVariant[] = [];
    const files = data.files || {};
    for (const [key, info] of Object.entries(files)) {
      if (!info?.url) continue;
      const candidate = info.url.startsWith('//') ? `https:${info.url}` : info.url;
      const safe = cleanMediaCandidateUrl(candidate, canonicalUrl);
      if (!safe) continue;
      const { format, mime } = inferDownloadFormatFromUrlOrMime(safe);
      const q =
        info.width && info.height
          ? `${info.width}x${info.height}`
          : key.toUpperCase();
      variants.push({
        id: `st-${key}`,
        label: `Streamable ${q} (${format.toUpperCase()})`,
        quality: q,
        format,
        mimeType: mime,
        directUrl: safe,
        sizeBytes: typeof info.size === 'number' ? info.size : undefined,
        recommended: key === 'mp4',
      });
    }

    const deduped = dedupeVariants(variants);
    const thumb = data.thumbnail_url
      ? cleanMediaCandidateUrl(
          data.thumbnail_url.startsWith('//') ? `https:${data.thumbnail_url}` : data.thumbnail_url,
          canonicalUrl
        ) ?? undefined
      : undefined;

    if (deduped.length > 0) {
      return {
        ok: true,
        provider: 'streamable',
        platformLabel: 'Streamable',
        title: data.title?.trim() || `Streamable ${stId}`,
        thumbnailUrl: thumb,
        canonicalUrl,
        variants: deduped,
        messageId: 'Video Streamable siap diunduh ke perangkat.',
        messageEn: 'Streamable video ready to save to your device.',
      };
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    provider: 'streamable',
    platformLabel: 'Streamable',
    title: `Streamable ${stId}`,
    canonicalUrl,
    variants: [],
    errorCode: 'STREAMABLE_NO_FILES',
    messageId: 'File MP4 Streamable tidak tersedia untuk diunduh.',
    messageEn: 'Streamable MP4 files are unavailable.',
  };
}

async function extractVimeoVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const vm = extractVimeoVideoRef(rawUrl);
  if (!vm) {
    return {
      ok: false,
      provider: 'vimeo',
      platformLabel: 'Vimeo',
      title: 'Video Vimeo',
      canonicalUrl: rawUrl,
      variants: [],
      errorCode: 'INVALID_VIMEO_URL',
      messageId: 'Tautan Vimeo tidak valid.',
      messageEn: 'Invalid Vimeo URL.',
    };
  }

  const configUrl = `https://player.vimeo.com/video/${encodeURIComponent(vm.id)}/config${
    vm.hash ? `?h=${encodeURIComponent(vm.hash)}` : ''
  }`;
  try {
    const { response } = await safePublicFetch(configUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Referer: 'https://vimeo.com/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      timeoutMs: 6500,
    });
    if (response.ok) {
      const text = (await readCappedTextSnippet(response, MAX_EXTRACTION_JSON_BYTES)).text;
      const cfg = JSON.parse(text) as {
        video?: {
          title?: string;
          duration?: number;
          owner?: { name?: string };
          thumbs?: Record<string, string>;
        };
        request?: {
          files?: {
            progressive?: Array<{
              url?: string;
              quality?: string;
              width?: number;
              height?: number;
              mime?: string;
            }>;
          };
        };
      };
      const prog = (cfg.request?.files?.progressive || []).slice();
      prog.sort((a, b) => (b.height ?? 0) - (a.height ?? 0));

      const variants: ExtractedDownloadVariant[] = [];
      prog.forEach((p, idx) => {
        if (!p.url) return;
        const safe = cleanMediaCandidateUrl(p.url, configUrl);
        if (!safe) return;
        const q = p.quality || (p.height ? `${p.height}p` : 'MP4');
        variants.push({
          id: `vimeo-${idx}-${q}`,
          label: `Vimeo ${q} (MP4)`,
          quality: q,
          format: 'mp4',
          mimeType: p.mime || 'video/mp4',
          directUrl: safe,
          recommended: idx === 0,
        });
      });

      const deduped = dedupeVariants(variants);
      const thumbs = cfg.video?.thumbs;
      const firstThumb = thumbs ? Object.values(thumbs).find((u) => u.startsWith('https://')) : undefined;
      if (deduped.length > 0) {
        return {
          ok: true,
          provider: 'vimeo',
          platformLabel: 'Vimeo',
          title: cfg.video?.title || `Vimeo ${vm.id}`,
          author: cfg.video?.owner?.name,
          thumbnailUrl: firstThumb,
          durationSeconds: cfg.video?.duration,
          canonicalUrl: vm.canonicalUrl,
          variants: deduped,
          messageId: `${deduped.length} resolusi Vimeo MP4 siap diunduh ke perangkat.`,
          messageEn: `${deduped.length} Vimeo MP4 resolution(s) ready to save.`,
        };
      }
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    provider: 'vimeo',
    platformLabel: 'Vimeo',
    title: `Vimeo ${vm.id}`,
    canonicalUrl: vm.canonicalUrl,
    variants: [],
    errorCode: 'VIMEO_RESTRICTED',
    messageId:
      'Pemilik video Vimeo menonaktifkan unduhan progresif atau membatasi akses domain pada video ini.',
    messageEn: 'Vimeo progressive MP4 download is disabled or domain-restricted by the creator.',
  };
}

async function extractGoogleDriveVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const gd =
    extractGoogleDriveFileInfo(rawUrl) ||
    extractGoogleDriveFileInfo(`google_drive:${rawUrl}`);
  if (!gd) {
    return {
      ok: false,
      provider: 'google_drive',
      platformLabel: 'Google Drive',
      title: 'File Google Drive',
      canonicalUrl: rawUrl,
      variants: [],
      errorCode: 'INVALID_GDRIVE_URL',
      messageId: 'Tautan Google Drive tidak valid.',
      messageEn: 'Invalid Google Drive URL.',
    };
  }

  const downloadUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
    gd.id
  )}&export=download&confirm=t`;
  try {
    const { response } = await safePublicFetch(downloadUrl, {
      method: 'GET',
      headers: { Range: 'bytes=0-1023' },
      timeoutMs: 6500,
    });
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    const cl = Number(response.headers.get('content-length') || 0);
    if (
      response.ok &&
      !ct.includes('text/html') &&
      (ct.startsWith('video/') || ct.includes('octet-stream'))
    ) {
      const { format, mime } = inferDownloadFormatFromUrlOrMime(downloadUrl, ct);
      return {
        ok: true,
        provider: 'google_drive',
        platformLabel: 'Google Drive',
        title: `Video Google Drive (${gd.id.slice(0, 10)})`,
        canonicalUrl: gd.canonicalUrl,
        variants: [
          {
            id: 'gdrive-orig',
            label: `File Asli Google Drive (${format.toUpperCase()})`,
            quality: 'Original',
            format,
            mimeType: mime,
            directUrl: downloadUrl,
            sizeBytes: Number.isFinite(cl) && cl > 0 ? cl : undefined,
            recommended: true,
          },
        ],
        messageId: 'File video Google Drive publik siap diunduh ke perangkat.',
        messageEn: 'Public Google Drive video file ready to download.',
      };
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    provider: 'google_drive',
    platformLabel: 'Google Drive',
    title: `Google Drive (${gd.id})`,
    canonicalUrl: gd.canonicalUrl,
    variants: [],
    errorCode: 'GDRIVE_PRIVATE_OR_TOO_LARGE',
    messageId:
      'File Google Drive bersifat privat atau memerlukan konfirmasi Google Drive di browser. Pastikan izin disetel ke "Siapa saja yang memiliki link".',
    messageEn:
      'Google Drive file is private or requires browser confirmation. Ensure link sharing is set to Anyone with the link.',
  };
}

async function extractArchiveOrgVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const ao =
    extractArchiveOrgInfo(rawUrl) ||
    extractArchiveOrgInfo(`archive_org:${rawUrl}`);
  if (!ao) {
    return {
      ok: false,
      provider: 'archive_org',
      platformLabel: 'Internet Archive',
      title: 'Archive.org Video',
      canonicalUrl: rawUrl,
      variants: [],
      errorCode: 'INVALID_ARCHIVE_URL',
      messageId: 'Tautan Internet Archive tidak valid.',
      messageEn: 'Invalid Internet Archive URL.',
    };
  }

  try {
    const { response } = await safePublicFetch(ao.metadataUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (response.ok) {
      const text = (await readCappedTextSnippet(response, MAX_EXTRACTION_JSON_BYTES)).text;
      const meta = JSON.parse(text) as {
        server?: string;
        dir?: string;
        metadata?: { title?: string | string[]; creator?: string | string[] };
        files?: Array<{ name?: string; size?: string | number; format?: string }>;
      };
      if (meta.server && meta.dir && Array.isArray(meta.files)) {
        const mediaFiles = meta.files.filter(
          (f) => typeof f.name === 'string' && /\.(?:mp4|webm|m4v|mov)$/i.test(f.name)
        );
        const variants: ExtractedDownloadVariant[] = [];
        mediaFiles.slice(0, 5).forEach((f, idx) => {
          const encoded = f.name!
            .split('/')
            .map((p) => encodeURIComponent(p))
            .join('/');
          const candidate = `https://${meta.server}${meta.dir}/${encoded}`;
          const safe = cleanMediaCandidateUrl(candidate, ao.canonicalUrl);
          if (!safe) return;
          const { format, mime } = inferDownloadFormatFromUrlOrMime(safe);
          const sz = f.size ? Number(f.size) : undefined;
          variants.push({
            id: `ao-${idx}`,
            label: `${f.format || format.toUpperCase()} (${f.name!.split('/').pop()})`,
            quality: f.format || 'Original',
            format,
            mimeType: mime,
            directUrl: safe,
            sizeBytes: sz && Number.isFinite(sz) ? sz : undefined,
            recommended: idx === 0,
          });
        });

        const deduped = dedupeVariants(variants);
        if (deduped.length > 0) {
          const titleVal = Array.isArray(meta.metadata?.title)
            ? meta.metadata?.title[0]
            : meta.metadata?.title;
          const authorVal = Array.isArray(meta.metadata?.creator)
            ? meta.metadata?.creator[0]
            : meta.metadata?.creator;
          return {
            ok: true,
            provider: 'archive_org',
            platformLabel: 'Internet Archive',
            title: titleVal || ao.id,
            author: authorVal,
            thumbnailUrl: ao.thumbnailUrl,
            canonicalUrl: ao.canonicalUrl,
            variants: deduped,
            messageId: `${deduped.length} file video Internet Archive siap diunduh.`,
            messageEn: `${deduped.length} Internet Archive video file(s) ready to download.`,
          };
        }
      }
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    provider: 'archive_org',
    platformLabel: 'Internet Archive',
    title: ao.id,
    thumbnailUrl: ao.thumbnailUrl,
    canonicalUrl: ao.canonicalUrl,
    variants: [],
    errorCode: 'ARCHIVE_NO_VIDEO',
    messageId: 'Tidak ditemukan file MP4/WebM langsung pada item Internet Archive ini.',
    messageEn: 'No direct MP4/WebM files found in this Internet Archive item.',
  };
}

async function extractYouTubeVariants(rawUrl: string): Promise<MediaExtractionOutcome> {
  const yt = extractYouTubeEmbedTarget(rawUrl);
  if (!yt || yt.kind !== 'video') {
    return {
      ok: false,
      provider: 'youtube',
      platformLabel: 'YouTube',
      title: 'Video YouTube',
      canonicalUrl: rawUrl,
      variants: [],
      errorCode: 'YOUTUBE_SINGLE_VIDEO_REQUIRED',
      messageId: 'Masukkan tautan satu video YouTube (youtube.com/watch?v=... atau youtu.be/...).',
      messageEn: 'Provide a single YouTube video URL (watch?v=... or youtu.be/...).',
    };
  }

  const canonicalUrl = yt.canonicalUrl;
  const thumb = getYouTubeThumbnailUrl(yt.videoId);
  let title = `YouTube Video (${yt.videoId})`;
  let author: string | undefined;

  try {
    const oe = await safePublicFetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`,
      { method: 'GET', timeoutMs: 4500 }
    );
    if (oe.response.ok) {
      const oeJson = JSON.parse(
        (await readCappedTextSnippet(oe.response, 32 * 1024)).text
      ) as { title?: string; author_name?: string };
      if (oeJson.title) title = oeJson.title;
      if (oeJson.author_name) author = oeJson.author_name;
    }
  } catch {
    // optional metadata
  }

  try {
    const playerRes = await safePublicFetch('https://www.youtube.com/youtubei/v1/player', {
      method: 'POST',
      timeoutMs: 5500,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'com.google.android.youtube/19.29.37 (Linux; U; Android 11) gzip',
      },
      body: JSON.stringify({
        videoId: yt.videoId,
        context: {
          client: {
            clientName: 'ANDROID',
            clientVersion: '19.29.37',
            androidSdkVersion: 30,
            hl: 'en',
            gl: 'US',
          },
        },
      }),
    });

    if (playerRes.response.ok) {
      const data = JSON.parse(
        (await readCappedTextSnippet(playerRes.response, MAX_EXTRACTION_JSON_BYTES)).text
      ) as {
        videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
        streamingData?: {
          formats?: Array<{
            url?: string;
            mimeType?: string;
            qualityLabel?: string;
            contentLength?: string;
          }>;
        };
      };

      if (data.videoDetails?.title) title = data.videoDetails.title;
      if (data.videoDetails?.author) author = data.videoDetails.author;

      const variants: ExtractedDownloadVariant[] = [];
      for (const f of data.streamingData?.formats || []) {
        if (!f.url || !f.mimeType?.includes('video/mp4')) continue;
        const safe = cleanMediaCandidateUrl(f.url, canonicalUrl);
        if (!safe) continue;
        const sizeNum = f.contentLength ? Number(f.contentLength) : undefined;
        variants.push({
          id: `yt-${f.qualityLabel || variants.length}`,
          label: `YouTube ${f.qualityLabel || 'MP4'} (Audio + Video)`,
          quality: f.qualityLabel || 'MP4',
          format: 'mp4',
          mimeType: 'video/mp4',
          directUrl: safe,
          sizeBytes: sizeNum && Number.isFinite(sizeNum) ? sizeNum : undefined,
        });
      }

      const deduped = dedupeVariants(variants);
      if (deduped.length > 0) {
        return {
          ok: true,
          provider: 'youtube',
          platformLabel: 'YouTube',
          title,
          author,
          thumbnailUrl: thumb,
          durationSeconds: data.videoDetails?.lengthSeconds
            ? Number(data.videoDetails.lengthSeconds)
            : undefined,
          canonicalUrl,
          variants: deduped,
          messageId: `${deduped.length} pilihan unduhan YouTube MP4 siap disimpan.`,
          messageEn: `${deduped.length} YouTube MP4 download option(s) ready.`,
        };
      }
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    provider: 'youtube',
    platformLabel: 'YouTube',
    title,
    author,
    thumbnailUrl: thumb,
    canonicalUrl,
    variants: [],
    errorCode: 'YOUTUBE_PROTECTED_OR_BOT_CHECK',
    messageId:
      'YouTube membatasi ekstraksi unduhan langsung dari IP server cloud. Gunakan tautan langsung (.mp4/.webm), Facebook, Instagram, X, TikTok, Streamable, atau Archive.org.',
    messageEn:
      'YouTube restricts direct MP4 extraction from cloud server IPs. Try a direct .mp4/.webm link or Facebook, Instagram, X, TikTok, Streamable, or Archive.org.',
  };
}

export async function extractDownloadableMediaFromUrl(
  rawInput: string
): Promise<MediaExtractionOutcome> {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      provider: 'unknown',
      platformLabel: 'Tidak Dikenal',
      title: '',
      canonicalUrl: '',
      variants: [],
      errorCode: 'EMPTY_URL',
      messageId: 'Masukkan tautan video terlebih dahulu.',
      messageEn: 'Please paste a video URL first.',
    };
  }

  // Normalize bare hostnames (e.g. "fb.watch/..." -> "https://fb.watch/...")
  const normalizedInput =
    /^https?:\/\//i.test(trimmed) || trimmed.includes(':')
      ? trimmed
      : `https://${trimmed}`;

  const detected = detectVideoSourceFromInput(normalizedInput);

  if (detected.detected) {
    const src = detected.detected;
    if (src.provider === 'facebook') return extractFacebookVariants(src.canonicalUrl);
    if (src.provider === 'instagram') return extractInstagramVariants(src.canonicalUrl);
    if (src.provider === 'x') return extractXVariants(src.canonicalUrl);
    if (src.provider === 'tiktok') return extractTikTokVariants(src.canonicalUrl);
    if (src.provider === 'streamable') return extractStreamableVariants(src.canonicalUrl);
    if (src.provider === 'vimeo') return extractVimeoVariants(src.canonicalUrl);
    if (src.provider === 'google_drive') return extractGoogleDriveVariants(src.canonicalUrl);
    if (src.provider === 'archive_org') return extractArchiveOrgVariants(src.canonicalUrl);
    if (src.provider === 'youtube') return extractYouTubeVariants(src.canonicalUrl);
  }

  // Fallback: inspect via universal inspector (Direct MP4/WebM/MOV/Dropbox/HTML page extraction)
  try {
    await assertPublicRoutableTarget(normalizedInput);
  } catch (err) {
    return {
      ok: false,
      provider: 'unknown',
      platformLabel: 'Diblokir',
      title: '',
      canonicalUrl: normalizedInput,
      variants: [],
      errorCode: 'URL_VALIDATION_FAILED',
      messageId:
        err instanceof Error
          ? `Tautan ditolak kebijakan keamanan: ${err.message}`
          : 'Tautan tidak memenuhi kebijakan keamanan HTTPS.',
      messageEn:
        err instanceof Error ? err.message : 'URL rejected by security policy.',
    };
  }

  const diag = await inspectUniversalVideoLink(normalizedInput);

  if (
    diag.detected &&
    diag.provider === 'direct_video' &&
    diag.linkStatus !== 'unavailable' &&
    diag.directFormat !== 'hls' &&
    diag.directFormat !== 'dash'
  ) {
    const safeUrl = cleanMediaCandidateUrl(diag.canonicalUrl, normalizedInput);
    if (safeUrl) {
      const { format, mime } = inferDownloadFormatFromUrlOrMime(safeUrl, diag.mimeType);
      const urlName = new URL(safeUrl).pathname.split('/').pop() || 'video-deloken';
      return {
        ok: true,
        provider: 'direct_video',
        platformLabel: diag.platformLabel || 'Video Langsung',
        title: diag.titleHint || decodeURIComponent(urlName).replace(/\.[^/.]+$/, '') || 'Video',
        thumbnailUrl: diag.thumbnailUrl,
        durationSeconds: diag.durationSecondsHint,
        canonicalUrl: safeUrl,
        variants: [
          {
            id: 'direct-main',
            label: `Video Langsung (${format.toUpperCase()})`,
            quality: 'Original',
            format,
            mimeType: mime,
            directUrl: safeUrl,
            sizeBytes: diag.contentLength,
            recommended: true,
          },
        ],
        messageId: 'File video langsung terverifikasi dan siap disimpan ke perangkat.',
        messageEn: 'Direct video verified and ready to save to your device.',
      };
    }
  }

  // Last-resort HTML scrape for <video> / og:video direct MP4/WebM URLs
  try {
    const { response, finalUrl } = await safePublicFetch(normalizedInput, {
      method: 'GET',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      timeoutMs: 6500,
    });
    if (response.ok) {
      const ct = (response.headers.get('content-type') || '').toLowerCase();
      if (ct.startsWith('video/') || inferDirectFormatFromUrl(new URL(finalUrl))) {
        const { format, mime } = inferDownloadFormatFromUrlOrMime(finalUrl, ct);
        return {
          ok: true,
          provider: 'direct_video',
          platformLabel: 'Video Langsung',
          title: 'Video Langsung',
          canonicalUrl: finalUrl,
          variants: [
            {
              id: 'direct-probe',
              label: `File Video (${format.toUpperCase()})`,
              quality: 'Original',
              format,
              mimeType: mime,
              directUrl: finalUrl,
              recommended: true,
            },
          ],
          messageId: 'File video terdeteksi dan siap disimpan ke perangkat.',
          messageEn: 'Video file detected and ready to save to your device.',
        };
      }

      const html = (await readCappedTextSnippet(response, MAX_EXTRACTION_HTML_BYTES)).text;
      const meta = extractHtmlVideoMetadataAndCandidates(html, finalUrl);
      const fileCandidates = meta.directUrls.filter((u: string) => {
        if (/\.(?:m3u8|mpd)(?:[?#]|$)/i.test(u)) return false;
        try {
          const parsedCandidate = new URL(u);
          const parsedBase = new URL(finalUrl);
          const normCandPath = parsedCandidate.pathname.replace(/\/+$/, '');
          const normBasePath = parsedBase.pathname.replace(/\/+$/, '');
          if (
            parsedCandidate.hostname === parsedBase.hostname &&
            normCandPath === normBasePath &&
            !inferDirectFormatFromUrl(parsedCandidate)
          ) {
            return false;
          }
        } catch {
          return false;
        }
        return true;
      });
      if (fileCandidates.length > 0) {
        const variants: ExtractedDownloadVariant[] = fileCandidates
          .slice(0, 4)
          .map((u: string, idx: number) => {
          const { format, mime } = inferDownloadFormatFromUrlOrMime(u);
          return {
            id: `html-vid-${idx}`,
            label: `Video Halaman Web #${idx + 1} (${format.toUpperCase()})`,
            quality: 'Original',
            format,
            mimeType: mime,
            directUrl: u,
            recommended: idx === 0,
          };
        });
        return {
          ok: true,
          provider: 'html_embed',
          platformLabel: 'Halaman Web',
          title: meta.title || 'Video Web',
          thumbnailUrl: meta.thumbnailUrl,
          canonicalUrl: finalUrl,
          variants,
          messageId: `${variants.length} tautan video berhasil diekstrak dari halaman web.`,
          messageEn: `${variants.length} video file(s) extracted from web page.`,
        };
      }
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    provider: detected.detected?.provider || diag.provider || 'unknown',
    platformLabel: diag.platformLabel || 'Tautan Video',
    title: diag.titleHint || 'Video',
    thumbnailUrl: diag.thumbnailUrl,
    canonicalUrl: diag.canonicalUrl || normalizedInput,
    variants: [],
    errorCode: 'NO_DIRECT_DOWNLOADABLE_STREAM',
    messageId:
      'Tidak ditemukan file video MP4/WebM langsung dari tautan ini (kemungkinan halaman hanya menyediakan embed tertutup atau memerlukan login).',
    messageEn:
      'No direct MP4/WebM downloadable stream could be extracted from this link.',
  };
}
