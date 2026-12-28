import { stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  MAX_EMBED_BYTES,
  MAX_EMBED_GZIP_BYTES,
  parseManifest,
} from '@storeware/plugin-sdk/manifest';
import { HostingError, sha256Hex } from './hosting';

/**
 * What `storeware app deploy` does for an app's `[[extensions.embeds]]`.
 *
 * Each embed's `source` is bundled on its own into one classic script, which
 * the shop page loads `async` from Storeware's CDN with its hash as the tag's
 * `integrity`. Not minified: a person at Storeware reads every version of an
 * embed's code before merchants are given it, and compares it line by line
 * with the last, so it is kept as written. Gzip takes most of the difference,
 * and the gzipped size is what `MAX_EMBED_GZIP_BYTES` holds.
 */

const kilobytes = (bytes: number) => (bytes / 1024).toFixed(1);

/** Bundles one embed. Deterministic, so the same code is the same hash. */
export async function bundleEmbed(
  folder: string,
  source: string,
): Promise<{ bytes: Uint8Array; sha256: string; gzipped: number }> {
  const entry = resolve(folder, source);
  if (!entry.startsWith(resolve(folder) + sep)) {
    throw new HostingError(
      `An embed's source must be a file inside the app, and ${source} is not.`,
    );
  }
  const found = await stat(entry).catch(() => null);
  if (!found?.isFile()) throw new HostingError(`No file at ${source}, which an embed names.`);

  const { build } = await import('esbuild');
  let output: Uint8Array;
  try {
    const result = await build({
      absWorkingDir: resolve(folder),
      entryPoints: [source],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2020',
      minify: false,
      sourcemap: false,
      legalComments: 'none',
      charset: 'utf8',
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
  if (output.byteLength === 0) throw new HostingError(`The embed at ${source} came out empty.`);
  if (output.byteLength > MAX_EMBED_BYTES) {
    throw new HostingError(
      `The embed at ${source} is ${kilobytes(output.byteLength)} KB, and an embed may be at most ${kilobytes(MAX_EMBED_BYTES)} KB before gzip.`,
    );
  }
  const gzipped = gzipSync(output).byteLength;
  if (gzipped > MAX_EMBED_GZIP_BYTES) {
    throw new HostingError(
      `The embed at ${source} is ${kilobytes(gzipped)} KB gzipped, and an embed may be at most ${kilobytes(MAX_EMBED_GZIP_BYTES)} KB. It loads on every page it names, so drop what it does not need.`,
    );
  }
  return { bytes: output, sha256: sha256Hex(output), gzipped };
}

const EMBEDS_HEADER =
  /^\s*\[\[\s*(?:extensions\.embeds|"extensions"\.embeds|extensions\."embeds"|"extensions"\."embeds")\s*\]\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const HANDLE_LINE = /^\s*(?:handle|"handle"|'handle')\s*=\s*["']([^"']+)["']/;
const SHA_KEY = /^\s*(?:sha256|"sha256"|'sha256')\s*=/;

/**
 * The manifest's text with each embed's `sha256` set, by handle. Only those
 * lines change, and the result is read back to check every hash landed.
 */
export function withEmbedHashes(source: string, hashes: Readonly<Record<string, string>>): string {
  const lines = source.split('\n');
  const tables: { start: number; end: number }[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    if (!EMBEDS_HEADER.test(lines[at]!.replace(/\r$/, ''))) continue;
    let end = lines.length;
    for (let next = at + 1; next < lines.length; next += 1) {
      if (ANY_HEADER.test(lines[next]!)) {
        end = next;
        break;
      }
    }
    tables.push({ start: at, end });
  }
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
    if (parsed.extensions?.embeds?.find((embed) => embed.handle === handle)?.sha256 !== sha256) {
      throw new HostingError(
        `Could not set the sha256 of embed ${handle} in storeware.app.toml. Keep each [[extensions.embeds]] a plain table with one key per line.`,
      );
    }
  }
  return text;
}
