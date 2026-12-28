import { describe, expect, it } from 'vitest';
import { SHEET_LIMIT, SHEET_SOURCE_LIMIT, checkThemeSheet, designContract } from './sheet';

/**
 * The sheet check is the whole gate between a stranger's CSS and every shop
 * that installs it, with no person after it. Each refusal is held here by a
 * sheet that tries to get past it.
 */

const says = (css: string): string[] => checkThemeSheet(css).problems.map((p) => p.says);
const refused = (css: string): boolean => checkThemeSheet(css).css === null;

describe('a sheet the platform accepts', () => {
  it('comes back wholly inside the theme layer, minified', () => {
    const result = checkThemeSheet(`
      /* the card */
      .sw-card { border-radius: 0; color: var(--sw-fg); }
      @media (min-width: 40rem) { .sw-card { padding: 2rem; } }
    `);
    expect(result.problems).toEqual([]);
    expect(result.css).toBe(
      '@layer theme{.sw-card{border-radius:0;color:var(--sw-fg)}@media (min-width:40rem){.sw-card{padding:2rem}}}',
    );
    expect(result.bytes).toBe(result.css!.length);
  });

  it('keeps nested layers inside the theme layer', () => {
    expect(checkThemeSheet('@layer base { .a { color: red } }').css).toBe(
      '@layer theme{@layer base{.a{color:red}}}',
    );
  });

  it('lets the page root carry colours and custom properties', () => {
    expect(refused(':root { --sw-radius: 0; } body { background: var(--sw-bg); }')).toBe(false);
  });

  it('lets an animation run on an element, and keyframes set what they like', () => {
    expect(
      refused(
        '@keyframes rise { from { opacity: 0 } to { opacity: 1 } } .a { animation: rise 1s }',
      ),
    ).toBe(false);
  });

  it('keeps escapes inside a quoted string', () => {
    expect(refused('.q::before { content: "\\201C" }')).toBe(false);
  });
});

describe('nothing is fetched', () => {
  it.each([
    ['a url token', '.a { background: url(https://example.com/x.png) }'],
    ['a quoted url', '.a { background: url("https://example.com/x.png") }'],
    ['an import', '@import "https://example.com/x.css";'],
    ['a typeface', '@font-face { font-family: X; src: local(X) }'],
    ['image-set', '.a { background: image-set("x.png" 1x) }'],
    ['src()', '.a { background: src("x.png") }'],
    ['a url in a custom property', ':root { --pic: url(https://example.com/x.png) }'],
    ['an upper-case URL', '.a { background: URL(https://example.com/x.png) }'],
    ['an expression', '.a { width: expression(alert(1)) }'],
  ])('refuses %s', (_name, css) => {
    expect(refused(css)).toBe(true);
  });

  it('refuses a function name spelled with an escape', () => {
    expect(says('.a { background: \\75 rl(x.png) }').join(' ')).toMatch(/Escapes/);
  });
});

describe('it never outranks the platform', () => {
  it('refuses !important, naming the property', () => {
    expect(says('.a { display: none !important }')).toEqual([
      expect.stringContaining('!important on display'),
    ]);
  });

  it('refuses !important in a custom property too', () => {
    expect(refused(':root { --sw-fg: red !important }')).toBe(true);
  });

  it.each(['property', 'namespace', 'charset', 'page'])('refuses @%s', (name) => {
    const css =
      name === 'property'
        ? '@property --sw-fg { syntax: "<length>"; inherits: true; initial-value: 0px }'
        : name === 'namespace'
          ? '@namespace svg url(http://www.w3.org/2000/svg);'
          : name === 'charset'
            ? '@charset "utf-8";'
            : '@page { margin: 0 }';
    expect(refused(css)).toBe(true);
  });

  it('refuses the old ways to run code', () => {
    expect(refused('.a { behavior: none }')).toBe(true);
    expect(refused('.a { -moz-binding: none }')).toBe(true);
  });

  it('cannot close the layer early, because the sheet is rebuilt from what was parsed', () => {
    const result = checkThemeSheet('.a { color: red } } .b { display: none }');
    if (result.css) expect(result.css.indexOf('}}')).toBe(result.css.length - 2);
  });
});

describe('the platform’s own parts stay visible', () => {
  it('refuses a selector naming a platform part', () => {
    expect(refused('[data-sw-platform] { opacity: 0 }')).toBe(true);
    expect(refused('.sw-consent { color: red }')).toBe(true);
    expect(refused('.sw-footer .sw-report a { font-size: 0 }')).toBe(true);
    expect(refused(':is(.x, .sw-currency) { color: red }')).toBe(true);
    expect(refused('footer [data-sw-platform="legal"] a { color: red }')).toBe(true);
    expect(refused('.x:has([DATA-SW-PLATFORM]) { color: red }')).toBe(true);
  });

  it.each([
    ['html', 'html { display: none }'],
    ['body', 'body { visibility: hidden }'],
    [':root', ':root { opacity: 0 }'],
    ['*', '* { pointer-events: none }'],
    ['an attribute alone', '[data-sw-theme="force"] { transform: scale(0) }'],
    ['the root in a media query', '@media all { body { filter: opacity(0) } }'],
    ['an animation on the root', 'body { animation: fade 1s forwards }'],
    ['the root reached through nesting', 'body { &:hover { display: none } }'],
    ['the root inside a nested at-rule', ':root { @media all { clip-path: inset(50%) } }'],
  ])('refuses hiding %s', (_name, css) => {
    expect(refused(css)).toBe(true);
  });

  it('reads display, visibility and opacity by value on the root', () => {
    expect(refused('body { display: flex; opacity: 1; visibility: visible }')).toBe(false);
    expect(refused('body { opacity: 0.4 }')).toBe(true);
    expect(refused('body { opacity: 40% }')).toBe(true);
    expect(refused('body { display: var(--d) }')).toBe(true);
    expect(refused('body { visibility: collapse }')).toBe(true);
  });

  it('protects what the design’s contract lists as holding a part', () => {
    const contract = {
      classes: ['sw-footer', 'sw-card'],
      containers: ['sw-footer'],
      containerTags: ['footer'],
      retired: {},
    };
    const check = (css: string) => checkThemeSheet(css, { contract }).css === null;
    expect(check('.sw-footer { display: none }')).toBe(true);
    expect(check('.sw-footer.dark { transform: translateY(100%) }')).toBe(true);
    expect(check('main > footer { opacity: 0 }')).toBe(true);
    expect(check('.sw-footer { display: grid; padding: 2rem }')).toBe(false);
    expect(check('.sw-card { display: none }')).toBe(false);
  });

  it('lets the same properties land on a named element', () => {
    expect(refused('.sw-card { display: none } body .sw-hero { opacity: 0.5 }')).toBe(false);
    expect(refused('body::before { display: block }')).toBe(false);
    expect(refused('.card { &:hover { opacity: 0.8 } }')).toBe(false);
  });
});

describe('the size of it', () => {
  it('refuses a sheet sent over the source limit before reading it', () => {
    const result = checkThemeSheet(`/*${'x'.repeat(SHEET_SOURCE_LIMIT)}*/`);
    expect(result.problems).toHaveLength(1);
  });

  it('measures the cleaned sheet, so comments cost nothing', () => {
    expect(refused(`/*${'x'.repeat(SHEET_LIMIT * 2)}*/ .a{color:red}`)).toBe(false);
  });

  it('refuses a cleaned sheet over the limit', () => {
    const rules = Array.from({ length: 3000 }, (_, i) => `.r${i}{color:red}`).join('');
    expect(says(rules).join(' ')).toMatch(/most a shop links/);
  });
});

describe('what it tells the author', () => {
  it('addresses each problem by line and column', () => {
    const result = checkThemeSheet('.a { color: red }\n.b { color: blue !important }', {
      file: 'my.css',
    });
    expect(result.problems.map((p) => p.at)).toEqual(['my.css:2:6']);
  });

  it('refuses a sheet a browser would read differently', () => {
    expect(refused('.a..b { color: red }')).toBe(true);
  });

  it('warns, and still accepts, a class the design does not carry', () => {
    const result = checkThemeSheet(
      '.sw-card, .nope:is(.also-nope) { color: red } .old { color: red }',
      {
        contract: {
          classes: ['sw-card'],
          containers: [],
          containerTags: [],
          retired: { old: '2027-01-01' },
        },
      },
    );
    expect(result.css).not.toBeNull();
    expect(result.warnings.map((w) => w.says)).toEqual([
      expect.stringContaining('.nope, .also-nope'),
      expect.stringContaining('.old (2027-01-01)'),
    ]);
  });
});

describe('the contracts generated from the designs', () => {
  it('has one for base and each design, and none for anything else', () => {
    expect(designContract('base')).toBeDefined();
    expect(designContract('force')).toBeDefined();
    expect(designContract('toString')).toBeUndefined();
  });

  it('keeps a design’s footer on the page', () => {
    const contract = designContract('force');
    const check = (css: string) => checkThemeSheet(css, { contract }).css === null;
    expect(check('.fs-footer { display: none }')).toBe(true);
    expect(check('.fs-footer { padding: 3rem }')).toBe(false);
    expect(check('div { opacity: 0 }')).toBe(true);
    expect(check('.fs-card { display: none }')).toBe(false);
  });
});
