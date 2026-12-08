import sharp from "sharp";
import { downloadImage } from "../http/image.ts";

/**
 * Photo fingerprints for spotting the same flat on different portals. Each photo gets two 64-bit difference
 * hashes (dHash): one of the whole picture and one of its centre square. Portals resize, recompress and crop to
 * their own aspect ratio; the centre survives cropping, the whole picture survives the rest. A pair of photos
 * is "the same" when either hash is within a few bits (unrelated photos are ~32 bits apart). Heavy crops (4:3 to
 * 16:9) don't match; the AI comparison covers those.
 */
export interface PhotoHash {
  full: bigint;
  centre: bigint;
}

export const MAX_HASHED_PHOTOS = 8;
const SAME_CENTRE = 8;
const SAME_FULL = 6;

async function dhash(img: sharp.Sharp): Promise<bigint> {
  const px = await img.greyscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
  let h = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) h = (h << 1n) | (px[y * 9 + x]! > px[y * 9 + x + 1]! ? 1n : 0n);
  return h;
}

/** Fingerprint one image; null for images that can't be read or are nearly blank (logos, placeholders). */
export async function hashPhoto(bytes: Uint8Array): Promise<PhotoHash | null> {
  try {
    const base = sharp(bytes, { failOn: "none" }).rotate();
    const { width, height } = await base.metadata();
    if (!width || !height || width < 64 || height < 64) return null;
    const side = Math.round(Math.min(width, height) * 0.6);
    const full = await dhash(base.clone());
    const centre = await dhash(base.clone().extract({ left: Math.round((width - side) / 2), top: Math.round((height - side) / 2), width: side, height: side }));
    if (isFlat(full) && isFlat(centre)) return null;
    return { full, centre };
  } catch {
    return null;
  }
}

/** Download and fingerprint the first few photos of a listing. */
export async function hashPhotos(urls: string[], max = MAX_HASHED_PHOTOS): Promise<PhotoHash[]> {
  const out: PhotoHash[] = [];
  for (const url of urls.slice(0, max)) {
    const img = await downloadImage(url, 10_000_000);
    const h = img ? await hashPhoto(img.bytes) : null;
    if (h) out.push(h);
  }
  return out;
}

export function hamming(a: bigint, b: bigint): number {
  let x = a ^ b;
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

export function samePhoto(a: PhotoHash, b: PhotoHash): boolean {
  return hamming(a.centre, b.centre) <= SAME_CENTRE || hamming(a.full, b.full) <= SAME_FULL;
}

/** How many of A's photos appear among B's. */
export function sharedPhotos(a: PhotoHash[], b: PhotoHash[]): number {
  return a.filter((x) => b.some((y) => samePhoto(x, y))).length;
}

/** Almost no edges: a blank or single-colour picture, which would match any other blank picture. */
function isFlat(h: bigint): boolean {
  const ones = hamming(h, 0n);
  return ones <= 4 || ones >= 60;
}

export const toHex = (h: bigint) => h.toString(16).padStart(16, "0");
export const fromHex = (s: string) => BigInt(`0x${s}`);
