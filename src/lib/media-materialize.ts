import type { ClipItem } from '../types/clip';

function dataUrlToBytes(dataUrl: string): number[] | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return null;
  const b64 = dataUrl.slice(commaIdx + 1);
  try {
    const bin = atob(b64);
    const bytes = new Array<number>(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export async function ensureClipLocalPath(
  clip: ClipItem,
): Promise<string | null> {
  if (clip.media?.localPath) {
    if (!window.electronAPI?.mediaExists) {
      return clip.media.localPath;
    }
    const exists = await window.electronAPI.mediaExists(clip.media.localPath);
    if (exists) {
      return clip.media.localPath;
    }
  }
  if (
    !clip.media?.dataUrl ||
    !window.electronAPI?.isElectron ||
    !window.electronAPI.saveMedia
  ) {
    return null;
  }
  const bytes = dataUrlToBytes(clip.media.dataUrl);
  if (!bytes || bytes.length === 0) return null;
  try {
    const saved = await window.electronAPI.saveMedia({
      fileName: clip.media.fileName || `image-${Date.now()}.png`,
      mimeType: clip.media.mimeType || 'image/png',
      bytes,
    });
    return saved.localPath;
  } catch {
    return null;
  }
}

export async function ensureClipsLocalPaths(
  clips: ClipItem[],
): Promise<{ paths: string[]; updatedById: Record<string, string> }> {
  const paths: string[] = [];
  const updatedById: Record<string, string> = {};

  for (const clip of clips) {
    if (clip.kind === 'text') continue;
    const prevPath = clip.media?.localPath;
    const materialized = await ensureClipLocalPath(clip);
    if (materialized) {
      paths.push(materialized);
      if (materialized !== prevPath) {
        updatedById[clip.id] = materialized;
      }
    }
  }

  return { paths, updatedById };
}
