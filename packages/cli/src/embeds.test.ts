import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundleEmbed, withEmbedHashes } from './embeds';

const MANIFEST = `[app]
slug = "stars"
name = "Stars"

[oauth]
scopes = ["products:read"]
redirect_uris = ["https://example.com/callback"]

[[extensions.embeds]]
handle = "stars"
name = "Review stars"
source = "src/embed.ts"
pages = ["product"]

[[extensions.embeds]]
handle = "chat"
name = "Chat"
source = "src/chat.ts"
sha256 = "${'0'.repeat(64)}"
pages = ["home"]
`;

describe('an embed as deploy bundles it', () => {
  it('is one readable script, the same bytes and hash each time', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'embed-'));
    await mkdir(join(folder, 'src'));
    await writeFile(
      join(folder, 'src/embed.ts'),
      `const stars: number = 4;\nexport {};\ndocument.body.dataset.stars = String(stars);\n`,
    );
    const first = await bundleEmbed(folder, 'src/embed.ts');
    const second = await bundleEmbed(folder, 'src/embed.ts');
    expect(first.sha256).toBe(second.sha256);
    const text = new TextDecoder().decode(first.bytes);
    // Not minified: a reviewer reads it line by line.
    expect(text.split('\n').length).toBeGreaterThan(2);
    expect(text).toContain('document.body.dataset.stars');
  });

  it('refuses a source outside the app', async () => {
    await expect(bundleEmbed('/tmp/app', '../elsewhere.ts')).rejects.toThrow(/inside the app/);
  });
});

describe('writing embed hashes into the manifest', () => {
  it('adds or replaces each embed’s sha256 by handle, and nothing else', () => {
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const text = withEmbedHashes(MANIFEST, { stars: a, chat: b });
    expect(text).toContain(`sha256 = "${a}"`);
    expect(text).toContain(`sha256 = "${b}"`);
    expect(text).not.toContain('0'.repeat(64));
    expect(text.split('\n').length).toBe(MANIFEST.split('\n').length + 1);
  });
});
