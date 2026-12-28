import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseManifest } from '@storeware/plugin-sdk/manifest';
import { HostingError } from './hosting';
import { bundlePixel, withPixelHashes } from './pixels';

const MANIFEST = `[app]
slug = "sample-pixel"
name = "Sample pixel"
url = "https://example.com"

[oauth]
scopes = ["products:read"]

[[web_pixels]]
handle = "counter"
name = "Visit counter"
source = "src/pixel.ts"
consent = ["analytics"]
events = ["page_viewed"]

[[web_pixels]]
handle = "sales"
name = "Sales"
source = "src/sales.ts"
sha256 = "${'0'.repeat(64)}"
consent = ["analytics", "marketing"]
events = ["checkout_completed"]
`;

describe('writing each pixel’s hash', () => {
  it('sets each by handle, replacing one already there and adding one that is not', () => {
    const text = withPixelHashes(MANIFEST, { counter: 'a'.repeat(64), sales: 'b'.repeat(64) });
    const pixels = parseManifest(text).web_pixels!;
    expect(pixels.map((pixel) => pixel.sha256)).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    // Nothing else moves: one added line and one changed.
    expect(text.split('\n')).toHaveLength(MANIFEST.split('\n').length + 1);
  });

  it('leaves a pixel it was given no hash for alone', () => {
    const text = withPixelHashes(MANIFEST, { counter: 'a'.repeat(64) });
    expect(parseManifest(text).web_pixels![1]!.sha256).toBe('0'.repeat(64));
  });
});

describe('bundling a pixel', () => {
  it('makes one minified classic script', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'pixel-'));
    await mkdir(join(folder, 'src'));
    await writeFile(
      join(folder, 'src/pixel.ts'),
      `const seen: string[] = [];\nself.addEventListener('message', (e: MessageEvent) => { seen.push(String(e.data)); });\n`,
    );
    const bundle = await bundlePixel(folder, 'src/pixel.ts');
    const code = new TextDecoder().decode(bundle.bytes);
    expect(code).not.toMatch(/^\s*import\b|\bexport\b/m);
    expect(bundle.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.gzipped).toBeLessThan(1024);
  });

  it('refuses a file outside the app', async () => {
    await expect(bundlePixel('/tmp/app', '../elsewhere.ts')).rejects.toBeInstanceOf(HostingError);
  });
});
