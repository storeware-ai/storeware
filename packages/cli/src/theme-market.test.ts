import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, publishThemeVersion } from './api';
import { parseArgs } from './args';
import { ThemeError } from './theme';
import {
  MAX_PREVIEWS,
  assetsFile,
  copyShapeProblems,
  explainApiError,
  listingEdit,
  measure,
  priceLine,
  pricesFrom,
  pictureKeys,
  readThemeFolder,
  releaseTheme,
  releasedLines,
  versionBody,
  type ReleaseApi,
  type ThemeFolder,
} from './theme-market';

const CREDENTIALS = {
  apiUrl: 'https://api.storeware.ai',
  adminUrl: 'https://app.storeware.ai/',
  token: 'tok',
  organizationId: 'org_1',
};

/** The first bytes of a PNG of the given size, which is all `measure` reads. */
function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

const theme = (over: Record<string, unknown> = {}) => ({
  storeware: 'theme',
  version: 3,
  name: 'Harbour',
  tokens: { accent: '#16150f' },
  art: { theme: 'base' },
  chrome: { logoPosition: 'left' },
  copy: { fr: { hero1abc: { heading: 'Bonjour' } } },
  templates: { home: [{ type: 'hero', image: 'asset:hero' }] },
  ...over,
});

describe('a theme file as the body of a version', () => {
  it('sends templates as the layout and keeps tokens, art, chrome and copy by name', () => {
    const file = theme();
    expect(versionBody(file, '  Wider pictures  ')).toEqual({
      tokens: { accent: '#16150f' },
      art: { theme: 'base' },
      chrome: { logoPosition: 'left' },
      layout: file.templates,
      copy: { fr: { hero1abc: { heading: 'Bonjour' } } },
      releaseNote: 'Wider pictures',
    });
  });

  it('fills what an older file lacks with empty objects, and leaves out what is not a token', () => {
    const body = versionBody({
      storeware: 'theme',
      version: 2,
      tokens: { accent: '#000000', radius: 4 },
      templates: {},
      assets: { 'asset:x': {} },
      store: 'st_1',
    });
    expect(body).toEqual({
      tokens: { accent: '#000000' },
      art: {},
      chrome: {},
      layout: {},
      copy: {},
    });
    expect(versionBody(theme(), '   ')).not.toHaveProperty('releaseNote');
  });

  it('finds the pictures bands and blocks name, once each, and never a media id', () => {
    const keys = pictureKeys({
      home: [
        { type: 'hero', image: 'asset:hero', id: 'abcdef1' },
        { type: 'gallery', blocks: [{ image: 'asset:one' }, { image: 'asset:hero' }] },
        { type: 'image', image: '0b6c1b0e-1f7a-4b9e-9a51-0c1d2e3f4a5b' },
      ],
      product: 'not a list',
    });
    expect(keys).toEqual(['asset:hero', 'asset:one']);
  });

  it('says where band copy is the wrong shape', () => {
    expect(copyShapeProblems(undefined)).toEqual([]);
    expect(copyShapeProblems({ fr: { band1: { heading: 'Oui' } } })).toEqual([]);
    expect(
      copyShapeProblems({ fr: { band1: { heading: 3 } }, de: 'nein' }).map((p) => p.at),
    ).toEqual(['copy.fr.band1.heading', 'copy.de']);
  });

  it('measures a picture from its first bytes, and admits it cannot read AVIF', () => {
    expect(measure(png(1600, 900))).toEqual({ width: 1600, height: 900 });
    expect(measure(new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70]))).toBeNull();
  });
});

describe('reading a theme folder', () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'storeware-theme-'));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const write = async (file: string, contents: string | Uint8Array) => {
    await mkdir(join(folder, file, '..'), { recursive: true });
    await writeFile(join(folder, file), contents);
  };

  it('carries the pictures the layout names, the screenshots, and the stylesheet', async () => {
    await write('theme.json', JSON.stringify(theme()));
    await write('assets/hero.png', png(1600, 900));
    await write('assets/leftover.png', png(10, 10));
    await write('theme.css', '/* mine */ body { color: red }');
    for (let i = 1; i <= MAX_PREVIEWS + 1; i += 1) {
      await write(`previews/${String(i).padStart(2, '0')}.png`, png(1200, 800));
    }
    await write('previews/notes.txt', 'not a picture');

    const read = await readThemeFolder(folder);

    expect(read.problems).toEqual([]);
    expect(read.pictures).toEqual([
      expect.objectContaining({
        key: 'asset:hero',
        contentType: 'image/png',
        width: 1600,
        height: 900,
        from: 'assets/hero.png',
        data: Buffer.from(png(1600, 900)).toString('base64'),
      }),
    ]);
    expect(read.warnings.map((w) => w.at)).toEqual(['assets/leftover.png']);
    expect(read.previews.map((p) => p.file)).toEqual([
      '01.png',
      '02.png',
      '03.png',
      '04.png',
      '05.png',
      '06.png',
      '07.png',
      '08.png',
    ]);
    expect(read.previewsLeft).toEqual(['09.png']);
    expect(read.stylesheet).toEqual({
      bytes: 30,
      linkedBytes: '@layer theme{body{color:red}}'.length,
      design: 'base',
    });
    expect(read.body.stylesheet).toBe('/* mine */ body { color: red }');
    expect(read.body.layout).toEqual(theme().templates);
  });

  it('refuses a stylesheet the platform would refuse, addressed by line', async () => {
    await write('theme.json', JSON.stringify(theme()));
    await write('assets/hero.png', png(1600, 900));
    await write('theme.css', '.a { color: red }\n.b { display: none !important }');

    const read = await readThemeFolder(folder);

    expect(read.problems.map((p) => p.at)).toEqual(['theme.css:2:6']);
    expect(read.problems[0]!.says).toMatch(/!important/);
  });

  it('takes the theme file itself as well as its folder, and a picture carried inside it', async () => {
    const data = Buffer.from(png(4, 3)).toString('base64');
    await write(
      'my-theme.json',
      JSON.stringify(
        theme({
          assets: { 'asset:hero': { contentType: 'image/png', data, width: 4, height: 3 } },
        }),
      ),
    );

    const read = await readThemeFolder(join(folder, 'my-theme.json'));

    expect(read.problems).toEqual([]);
    expect(read.pictures).toEqual([
      expect.objectContaining({ key: 'asset:hero', from: 'theme.json' }),
    ]);
    expect(read.stylesheet).toBeNull();
    expect(read.body.stylesheet).toBeUndefined();
  });

  it('refuses what the catalogue refuses, with the address of each', async () => {
    await write(
      'theme.json',
      JSON.stringify(
        theme({
          templates: { home: [{ type: 'hero', image: 'asset:missing' }, { type: 'plugin_block' }] },
          copy: { fr: 'bonjour' },
        }),
      ),
    );

    const read = await readThemeFolder(folder);
    const where = read.problems.map((problem) => problem.at);

    expect(where).toContain('templates.home[0].image');
    expect(where).toContain('templates.home[1].type');
    expect(where).toContain('copy.fr');
  });

  it('refuses a picture whose size it cannot read', async () => {
    await write('theme.json', JSON.stringify(theme()));
    await write('assets/hero.avif', new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70]));

    const read = await readThemeFolder(folder);

    expect(read.problems.map((p) => p.at)).toContain('assets/hero.avif');
  });

  it('refuses a file that is not a theme file before anything else', async () => {
    await write('theme.json', JSON.stringify({ name: 'package' }));
    await expect(readThemeFolder(folder)).rejects.toThrow(ThemeError);
  });
});

describe('the pictures as the assets route reads them', () => {
  it('is a theme file whose assets map is keyed by the whole asset key', () => {
    const file = assetsFile([
      {
        key: 'asset:hero',
        contentType: 'image/png',
        data: 'AAAA',
        bytes: 3,
        width: 4,
        height: 3,
        from: 'assets/hero.png',
      },
    ]);
    expect(file).toEqual({
      storeware: 'theme',
      version: 3,
      tokens: {},
      templates: {},
      assets: { 'asset:hero': { contentType: 'image/png', data: 'AAAA', width: 4, height: 3 } },
    });
  });
});

describe('what a refusal says', () => {
  it('prints every problem on a refused publish, in order', () => {
    const error = new ApiError(
      422,
      'validation',
      'That version cannot be published: 2 problems to fix first.',
      undefined,
      {
        problems: [
          { at: 'templates.home[0].type', says: 'Bands like this are fetched from a third party.' },
          {
            at: 'templates.home[1].image',
            says: 'A picture is named by the theme it travels with.',
          },
        ],
      },
    );

    expect(explainApiError(error, CREDENTIALS.adminUrl)).toEqual([
      'That version cannot be published: 2 problems to fix first.',
      '',
      '  error    templates.home[0].type: Bands like this are fetched from a third party.',
      '  error    templates.home[1].image: A picture is named by the theme it travels with.',
    ]);
  });

  it('points a developer refusal at the Developer page, by its type', () => {
    const lines = explainApiError(
      new ApiError(409, 'developer_terms_required', 'Accept the developer terms (version 4).'),
      CREDENTIALS.adminUrl,
    );
    expect(lines.at(-1)).toBe(
      'Accept the Developer Terms on the Developer page in the admin: https://app.storeware.ai/developer',
    );
  });

  it.each([
    ['Set up a developer profile for this organisation first.', 'developer profile'],
    ['Confirm your contact address before publishing.', 'contact address'],
    ['Storeware suspended harbour, so it cannot be changed or published.', 'beside the listing'],
  ])('points a plain conflict at the Developer page too: %s', (message, expected) => {
    const lines = explainApiError(new ApiError(409, 'conflict', message), CREDENTIALS.adminUrl);
    expect(lines[0]).toBe(message);
    expect(lines.at(-1)).toContain(expected);
    expect(lines.at(-1)).toContain('https://app.storeware.ai/developer');
  });

  it('leaves a conflict that is not about the developer alone', () => {
    const lines = explainApiError(
      new ApiError(409, 'conflict', 'The address harbour is taken.'),
      CREDENTIALS.adminUrl,
    );
    expect(lines).toEqual(['The address harbour is taken.']);
  });

  it('names the fields a request got wrong', () => {
    const lines = explainApiError(
      new ApiError(422, 'validation_failed', 'Request body is invalid', undefined, {
        fields: { slug: ['A theme address is lowercase letters, numbers and single hyphens.'] },
      }),
      CREDENTIALS.adminUrl,
    );
    expect(lines).toEqual([
      'Request body is invalid',
      '  slug: A theme address is lowercase letters, numbers and single hyphens.',
    ]);
  });

  it('carries the problems off the wire into the error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                type: 'validation',
                message: 'That version cannot be published: 1 problem to fix first.',
                problems: [{ at: 'templates.home[0].type', says: 'Not here.' }],
              },
            }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    try {
      const refused = await publishThemeVersion(CREDENTIALS, 'harbour', 2).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(ApiError);
      expect((refused as ApiError).detail.problems).toEqual([
        { at: 'templates.home[0].type', says: 'Not here.' },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('releasing', () => {
  const folder: ThemeFolder = {
    path: '/t/theme.json',
    body: versionBody(theme()),
    pictures: [
      {
        key: 'asset:hero',
        contentType: 'image/png',
        data: 'AAAA',
        bytes: 3,
        width: 4,
        height: 3,
        from: 'assets/hero.png',
      },
    ],
    previews: [
      { file: '01.png', contentType: 'image/png', data: 'BBBB', bytes: 3 },
      { file: '02.png', contentType: 'image/png', data: 'CCCC', bytes: 3 },
    ],
    previewsLeft: [],
    stylesheet: null,
    problems: [],
    warnings: [],
  };

  const version = (n: number, status: 'draft' | 'published' = 'draft') => ({
    id: `v${n}`,
    version: n,
    status,
    releaseNote: null,
    publishedAt: null,
    createdAt: '2026-11-19T10:00:00.000Z',
  });

  function stubs(over: Partial<ReleaseApi> = {}): ReleaseApi {
    return {
      draftThemeVersion: vi.fn(async () => version(4)),
      attachThemeAssets: vi.fn(async () => ({ carried: 1, remeasured: [], assetsDropped: 0 })),
      addThemePreview: vi.fn(async () => ({ position: 0 })),
      publishThemeVersion: vi.fn(async () => version(4, 'published')),
      ...over,
    };
  }

  it('drafts, sends the pictures and screenshots to that version, then publishes it', async () => {
    const api = stubs();
    const released = await releaseTheme(
      CREDENTIALS,
      { slug: 'harbour', folder, note: 'Wider pictures', draft: false },
      { api },
    );

    expect(api.draftThemeVersion).toHaveBeenCalledWith(CREDENTIALS, 'harbour', {
      ...folder.body,
      releaseNote: 'Wider pictures',
    });
    expect(api.attachThemeAssets).toHaveBeenCalledWith(
      CREDENTIALS,
      'harbour',
      4,
      assetsFile(folder.pictures),
    );
    expect(vi.mocked(api.addThemePreview).mock.calls.map((call) => call[3])).toEqual([
      { data: 'BBBB', contentType: 'image/png' },
      { data: 'CCCC', contentType: 'image/png' },
    ]);
    expect(api.publishThemeVersion).toHaveBeenCalledWith(CREDENTIALS, 'harbour', 4);
    expect(released).toMatchObject({ version: 4, published: true, previews: 2 });
    expect(releasedLines('harbour', released).at(-1)).toContain('Published version 4 of harbour.');
  });

  it('stops at the draft when asked, and sends no pictures when the layout names none', async () => {
    const api = stubs();
    const released = await releaseTheme(
      CREDENTIALS,
      { slug: 'harbour', folder: { ...folder, pictures: [], previews: [] }, draft: true },
      { api },
    );

    expect(api.attachThemeAssets).not.toHaveBeenCalled();
    expect(api.publishThemeVersion).not.toHaveBeenCalled();
    expect(releasedLines('harbour', released).at(-1)).toContain('is a draft that no shop sees');
  });

  it('says every problem when the publish is refused, and which version waits as a draft', async () => {
    const api = stubs({
      publishThemeVersion: vi.fn(async () => {
        throw new ApiError(422, 'validation', 'That version cannot be published.', undefined, {
          problems: [{ at: 'copy.zh-Hans', says: 'That is not a language a shop can hold.' }],
        });
      }),
    });

    const refused = await releaseTheme(
      CREDENTIALS,
      { slug: 'harbour', folder, draft: false },
      { api },
    ).catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(ThemeError);
    const message = (refused as ThemeError).message;
    expect(message).toContain('  error    copy.zh-Hans: That is not a language a shop can hold.');
    expect(message).toContain('Version 4 stays a draft');
    expect(message).toContain('makes version 5');
  });

  it('turns a developer refusal on the draft into the sentence that points at the Developer page', async () => {
    const api = stubs({
      draftThemeVersion: vi.fn(async () => {
        throw new ApiError(409, 'developer_profile_required', 'Set up a developer profile first.');
      }),
    });

    await expect(
      releaseTheme(CREDENTIALS, { slug: 'harbour', folder, draft: false }, { api }),
    ).rejects.toThrow(/Developer page in the admin: https:\/\/app\.storeware\.ai\/developer/);
    expect(api.attachThemeAssets).not.toHaveBeenCalled();
  });
});

describe('editing a listing from flags', () => {
  it('clears an optional field with an empty value, and keeps what was not given', () => {
    expect(
      listingEdit(parseArgs(['harbour', '--tagline', '', '--homepage', 'https://harbour.example'])),
    ).toEqual({ tagline: null, homepageUrl: 'https://harbour.example' });
  });

  it('refuses an empty name, and a flag with no value after it', () => {
    expect(() => listingEdit(parseArgs(['harbour', '--name', '']))).toThrow(ThemeError);
    expect(() => listingEdit(parseArgs(['harbour', '--tagline']))).toThrow(/takes a value/);
  });
});

describe('pricing a listing from a flag', () => {
  it('reads all four currencies in major units, as minor units', () => {
    expect(
      listingEdit(parseArgs(['harbour', '--price', 'usd=49,gbp=39.5,eur=45,inr=3999'])),
    ).toEqual({ prices: { usd: 4900, gbp: 3950, eur: 4500, inr: 399900 } });
  });

  it('makes a theme free with the word free', () => {
    expect(pricesFrom('free')).toBeNull();
    expect(priceLine(null)).toBe('free');
  });

  it('refuses a price missing a currency, naming a stranger, or out of bounds', () => {
    expect(() => pricesFrom('usd=49,gbp=39,eur=45')).toThrow(/Missing: inr/);
    expect(() => pricesFrom('usd=49,gbp=39,eur=45,inr=3999,jpy=10')).toThrow(/Not billed in: jpy/);
    expect(() => pricesFrom('usd=0.5,gbp=39,eur=45,inr=3999')).toThrow(/between 1.00/);
    expect(() => pricesFrom('usd=forty')).toThrow(/currency=amount/);
  });

  it('prints what one shop pays in each currency', () => {
    expect(priceLine({ usd: 4900, gbp: 3950, eur: 4500, inr: 399900 })).toBe(
      'usd 49.00, gbp 39.50, eur 45.00, inr 3999.00',
    );
  });
});
