import { describe, expect, it } from 'vitest';
import { parseManifest, WEB_PIXEL_EVENTS, type ManifestError } from './manifest';
import { register, type PixelMessage } from './web-pixel';

const BASE = `[app]
slug = "sample-pixel"
name = "Sample pixel"
url = "https://example.com"

[oauth]
scopes = ["products:read"]

[[settings]]
key = "label"
label = "Label"
type = "single_line_text"

[[settings]]
key = "api_key"
label = "Key"
type = "secret"
`;

const pixel = (extra = '') => `${BASE}
[[web_pixels]]
handle = "counter"
name = "Visit counter"
source = "src/pixel.ts"
consent = ["analytics"]
events = ["page_viewed", "checkout_completed"]
connect_hosts = ["collect.example.com"]
${extra}`;

const problems = (source: string): string[] => {
  try {
    parseManifest(source);
    return [];
  } catch (error) {
    return (error as ManifestError).issues;
  }
};

describe('[[web_pixels]]', () => {
  it('parses a pixel with its defaults', () => {
    const [counter] = parseManifest(pixel()).web_pixels!;
    expect(counter).toMatchObject({
      handle: 'counter',
      customer_data: 'none',
      settings: [],
      connect_hosts: ['collect.example.com'],
    });
  });

  it('hands a pixel a plain setting, never a secret', () => {
    expect(problems(pixel('settings = ["label"]'))).toEqual([]);
    expect(problems(pixel('settings = ["api_key"]')).join()).toMatch(/is a secret/);
    expect(problems(pixel('settings = ["nope"]')).join()).toMatch(/not one of this app’s/);
  });

  it('sends hashed customer data only with marketing consent and a server', () => {
    expect(problems(pixel('customer_data = "hashed"')).join()).toMatch(/needs "marketing"/);
    expect(problems(pixel('customer_data = "hashed"')).join()).toMatch(/needs server_url/);
  });

  it('never sends to another hosted app, and to its own only when hosted', () => {
    const other = pixel().replace('collect.example.com', 'other.storewareapps.com');
    expect(problems(other).join()).toMatch(/may not send to another hosted app/);
    const own = pixel().replace('collect.example.com', 'sample-pixel.storewareapps.com');
    expect(problems(own).join()).toMatch(/needs \[runtime\]/);
    expect(problems(`${own}\n[runtime]\nmain = "src/worker.ts"\n`)).toEqual([]);
  });

  it('holds an app to three pixels', () => {
    const one = (handle: string) =>
      `[[web_pixels]]\nhandle = "${handle}"\nname = "P"\nsource = "p.ts"\nconsent = ["analytics"]\nevents = ["page_viewed"]\n`;
    expect(problems(`${BASE}\n${['aa', 'bb', 'cc', 'dd'].map(one).join('\n')}`).join()).toMatch(
      /web_pixels/,
    );
  });

  it('refuses an event the shop front does not send', () => {
    expect(problems(pixel().replace('"page_viewed", ', '"page_seen", ')).length).toBeGreaterThan(0);
  });

  it('counts a server_url among the places data goes', () => {
    expect(problems(pixel('server_url = "http://collect.example.com/in"')).join()).toMatch(/https/);
  });

  it('names the events the shop front sends', () => {
    expect(WEB_PIXEL_EVENTS).toContain('checkout_completed');
  });
});

describe('register', () => {
  function worker() {
    let listener: ((message: { data: unknown }) => void) | null = null;
    return {
      scope: { addEventListener: (_: 'message', run: typeof listener) => (listener = run) },
      post: (message: PixelMessage) => listener!({ data: message }),
    };
  }

  const event = (name: 'page_viewed' | 'checkout_completed') =>
    ({
      id: 'e1',
      name,
      at: '2026-11-29T00:00:00.000Z',
      test: false,
      clientId: 'c',
      context: { path: '/', page: 'home' },
      data: {},
    }) as never;

  it('keeps events that arrive before the settings, and hands each to its handlers', () => {
    const { scope, post } = worker();
    const heard: string[] = [];
    register(({ analytics, settings }) => {
      expect(settings).toEqual({ label: 'Orelle' });
      analytics.subscribe('page_viewed', (e) => heard.push(`one:${e.name}`));
      analytics.subscribe('all_events', (e) => heard.push(`all:${e.name}`));
    }, scope);
    post({ t: 'event', event: event('checkout_completed') });
    post({
      t: 'init',
      init: {
        shop: 'o',
        storeId: 's',
        app: 'a',
        pixel: 'p',
        settings: { label: 'Orelle' },
        test: false,
      },
    });
    post({ t: 'event', event: event('page_viewed') });
    expect(heard).toEqual(['all:checkout_completed', 'one:page_viewed', 'all:page_viewed']);
  });

  it('keeps going when one handler throws', () => {
    const { scope, post } = worker();
    const heard: string[] = [];
    register(({ analytics }) => {
      analytics.subscribe('page_viewed', () => {
        throw new Error('boom');
      });
      analytics.subscribe('page_viewed', () => heard.push('second'));
    }, scope);
    post({
      t: 'init',
      init: { shop: 'o', storeId: 's', app: 'a', pixel: 'p', settings: {}, test: false },
    });
    const quiet = console.error;
    console.error = () => undefined;
    post({ t: 'event', event: event('page_viewed') });
    console.error = quiet;
    expect(heard).toEqual(['second']);
  });
});
