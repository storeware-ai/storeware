import { stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { MAX_PIXEL_GZIP_BYTES, parseManifest } from '@storeware/plugin-sdk/manifest';
import { HostingError, sha256Hex } from './hosting';

/**
 * What `storeware app deploy` does for an app's `[[web_pixels]]`.
 *
 * Each pixel's `source` is bundled on its own into one classic script, the
 * shape a Web Worker made from a `blob:` address runs, which is where
 * Storeware's runtime starts it inside the pixel's sandboxed frame. It is
 * minified, because it is loaded on every page of every shop that runs it,
 * and held to `MAX_PIXEL_GZIP_BYTES` gzipped. Uploaded under its SHA-256 like
 * a hosted bundle, and the manifest is sent with that hash in the pixel's
 * `sha256`, so a new pixel is a new release a merchant's shop moves to as
 * every other change does.
 */

const kilobytes = (bytes: number) => (bytes / 1024).toFixed(1);

/** Bundles one pixel. Deterministic, so the same code is the same hash. */
export async function bundlePixel(
  folder: string,
  source: string,
): Promise<{ bytes: Uint8Array; sha256: string; gzipped: number }> {
  const entry = resolve(folder, source);
  if (!entry.startsWith(resolve(folder) + sep)) {
    throw new HostingError(`A pixel's source must be a file inside the app, and ${source} is not.`);
  }
  const found = await stat(entry).catch(() => null);
  if (!found?.isFile()) throw new HostingError(`No file at ${source}, which a pixel names.`);

  const { build } = await import('esbuild');
  let output: Uint8Array;
  try {
    const result = await build({
      absWorkingDir: resolve(folder),
      entryPoints: [source],
      bundle: true,
      write: false,
      // A classic script: a Worker from a `blob:` address takes no imports.
      format: 'iife',
      platform: 'browser',
      conditions: ['worker', 'browser'],
      target: 'es2020',
      minify: true,
      sourcemap: false,
      legalComments: 'none',
      logLevel: 'silent',
    });
    output = result.outputFiles[0]?.contents ?? new Uint8Array();
  } catch (error) {
    const failures = (
      error as { errors?: { text: string; location?: { file: string; line: number } | null }[] }
    ).errors;
    if (failures?.length) {
      throw new HostingError(
        `Could not bundle ${source}:\n${failures
          .map((f) => `  ${f.location ? `${f.location.file}:${f.location.line}: ` : ''}${f.text}`)
          .join('\n')}`,
      );
    }
    throw error;
  }
  if (output.byteLength === 0) {
    throw new HostingError(`The pixel at ${source} came out empty. Call register() from it.`);
  }
  const gzipped = gzipSync(output).byteLength;
  if (gzipped > MAX_PIXEL_GZIP_BYTES) {
    throw new HostingError(
      `The pixel at ${source} is ${kilobytes(gzipped)} KB gzipped, and a pixel may be at most ${kilobytes(MAX_PIXEL_GZIP_BYTES)} KB. It runs on every page of every shop that has it, so drop what it does not need.`,
    );
  }
  return { bytes: output, sha256: sha256Hex(output), gzipped };
}

const PIXELS_HEADER = /^\s*\[\[\s*(?:web_pixels|"web_pixels"|'web_pixels')\s*\]\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const HANDLE_LINE = /^\s*(?:handle|"handle"|'handle')\s*=\s*["']([^"']+)["']/;
const SHA_KEY = /^\s*(?:sha256|"sha256"|'sha256')\s*=/;

/**
 * The manifest's text with each pixel's `sha256` set, by handle. Only those
 * lines change, as `withRuntimeBundle` changes one, and the result is read
 * back to check every hash landed where it was meant to.
 */
export function withPixelHashes(source: string, hashes: Readonly<Record<string, string>>): string {
  const lines = source.split('\n');
  const tables: { start: number; end: number }[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    if (!PIXELS_HEADER.test(lines[at]!.replace(/\r$/, ''))) continue;
    let end = lines.length;
    for (let next = at + 1; next < lines.length; next += 1) {
      if (ANY_HEADER.test(lines[next]!)) {
        end = next;
        break;
      }
    }
    tables.push({ start: at, end });
  }
  // From the last table up, so splicing a line in leaves earlier positions alone.
  for (const { start, end } of tables.reverse()) {
    const body = lines.slice(start + 1, end);
    const handle = body.map((line) => HANDLE_LINE.exec(line)?.[1]).find(Boolean);
    if (!handle || !(handle in hashes)) continue;
    const ending = lines[start]!.endsWith('\r') ? '\r' : '';
    const line = `sha256 = "${hashes[handle]}"${ending}`;
    const existing = body.findIndex((text) => SHA_KEY.test(text));
    if (existing === -1) lines.splice(start + 1, 0, line);
    else lines[start + 1 + existing] = line;
  }
  const text = lines.join('\n');

  const parsed = parseManifest(text);
  for (const [handle, sha256] of Object.entries(hashes)) {
    if (parsed.web_pixels?.find((pixel) => pixel.handle === handle)?.sha256 !== sha256) {
      throw new HostingError(
        `Could not set the sha256 of web pixel ${handle} in storeware.app.toml. Keep each [[web_pixels]] a plain table with one key per line.`,
      );
    }
  }
  return text;
}
