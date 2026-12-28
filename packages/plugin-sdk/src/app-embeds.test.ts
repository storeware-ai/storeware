import { describe, expect, it } from 'vitest';
import { EMBED_PAGES, ManifestError, parseManifest } from './manifest';

const SHA = 'a'.repeat(64);

function withEmbed(lines: string): string {
  return `
[app]
slug = "stars"
name = "Stars"

[oauth]
redirect_uris = ["https://stars.example.com/callback"]
scopes = ["products:read"]

[[extensions.embeds]]
handle = "stars"
name = "Review stars"
source = "src/embed.ts"
sha256 = "${SHA}"
${lines}
`;
}

function problems(source: string): string[] {
  try {
    parseManifest(source);
    return [];
  } catch (error) {
    if (error instanceof ManifestError) return error.issues.length ? error.issues : [error.message];
    throw error;
  }
}

describe('an app embed in the manifest', () => {
  it('parses, with no consent and no hosts by default', () => {
    const manifest = parseManifest(withEmbed('pages = ["product"]'));
    expect(manifest.extensions?.embeds).toEqual([
      {
        handle: 'stars',
        name: 'Review stars',
        source: 'src/embed.ts',
        sha256: SHA,
        consent: [],
        connect_hosts: [],
        frame_hosts: [],
        pages: ['product'],
      },
    ]);
  });

  it('has no page that holds a shopper’s own things or a card form', () => {
    for (const never of ['cart', 'checkout', 'account', 'orders', 'returns', 'quotes', 'trade']) {
      expect(EMBED_PAGES as readonly string[]).not.toContain(never);
      expect(() => parseManifest(withEmbed(`pages = ["${never}"]`))).toThrow(ManifestError);
    }
  });

  it('needs a page', () => {
    expect(() => parseManifest(withEmbed('pages = []'))).toThrow(ManifestError);
  });

  it('holds an embed to ten hosts, connect and frame together', () => {
    const hosts = (n: number, at: string) =>
      Array.from({ length: n }, (_, i) => `"h${i}.${at}.example.com"`).join(', ');
    expect(
      problems(
        withEmbed(
          `pages = ["home"]\nconnect_hosts = [${hosts(6, 'c')}]\nframe_hosts = [${hosts(4, 'f')}]`,
        ),
      ),
    ).toEqual([]);
    expect(
      problems(
        withEmbed(
          `pages = ["home"]\nconnect_hosts = [${hosts(6, 'c')}]\nframe_hosts = [${hosts(5, 'f')}]`,
        ),
      ).join('\n'),
    ).toMatch(/at most 10/);
  });

  it('refuses a host twice, a page twice, another hosted app and a host with a scheme', () => {
    const found = problems(
      withEmbed(
        'pages = ["home", "home"]\nconnect_hosts = ["api.example.com", "api.example.com", "other.storewareapps.com"]',
      ),
    ).join('\n');
    expect(found).toMatch(/lists a host twice/);
    expect(found).toMatch(/names a page twice/);
    expect(found).toMatch(/may not reach another hosted app/);
    expect(() =>
      parseManifest(withEmbed('pages = ["home"]\nconnect_hosts = ["https://api.example.com"]')),
    ).toThrow(ManifestError);
  });

  it('refuses a hand-written hash, two embeds sharing a handle, and a fourth embed', () => {
    expect(() => parseManifest(withEmbed('pages = ["home"]').replace(SHA, 'not-a-hash'))).toThrow(
      ManifestError,
    );
    const twice =
      withEmbed('pages = ["home"]') +
      `\n[[extensions.embeds]]\nhandle = "stars"\nname = "Again"\nsource = "src/b.ts"\npages = ["home"]\n`;
    expect(problems(twice).join('\n')).toMatch(/two share a handle/);
    const many =
      withEmbed('pages = ["home"]') +
      [2, 3, 4]
        .map(
          (n) =>
            `\n[[extensions.embeds]]\nhandle = "e${n}x"\nname = "E"\nsource = "src/e.ts"\npages = ["home"]\n`,
        )
        .join('');
    expect(() => parseManifest(many)).toThrow(ManifestError);
  });
});
