import type { WebPixelEventName } from './manifest';

/**
 * `@storeware/plugin-sdk/web-pixel`: the code of an app's web pixel.
 *
 * A pixel is bundled on its own by `storeware app deploy` and runs on the shop
 * front, one copy per pixel, in a Web Worker inside a `sandbox="allow-scripts"`
 * frame at `https://<slug>.storewareapps.com`. So it has no page to read, no
 * cookies, no storage that outlives the page, and can send only to the
 * `connect_hosts` its manifest declares. It hears the shop's events from
 * Storeware's loader, and only after the shopper agreed to everything its
 * `consent` names.
 *
 * ```ts
 * import { register } from '@storeware/plugin-sdk/web-pixel';
 *
 * register(({ analytics, settings }) => {
 *   analytics.subscribe('checkout_completed', (event) => {
 *     fetch('https://collect.example.com/sale', {
 *       method: 'POST',
 *       body: JSON.stringify({ account: settings.account_id, id: event.id, value: event.data.value }),
 *     });
 *   });
 * });
 * ```
 *
 * Kept free of every other module in the SDK but the manifest's types, so a
 * pixel bundles to a few hundred bytes of Storeware's code.
 */

/** What each event carries in `data`. Amounts are in major units, as on a price tag. */
export interface PixelEventData {
  page_viewed: Record<string, never>;
  product_viewed: { variantId: string; title: string; value: number; currency: string };
  collection_viewed: { handle: string; title: string };
  search_submitted: { query: string };
  cart_viewed: { value: number; currency: string; quantity: number };
  product_added_to_cart: {
    variantId: string;
    title: string;
    value: number;
    currency: string;
    quantity: number;
  };
  checkout_started: { value: number; currency: string; quantity: number };
  checkout_completed: {
    orderId: string;
    value: number;
    currency: string;
    /**
     * The buyer, as lower cased and trimmed SHA-256 hex, only in the copy sent
     * from the server and only for a pixel whose manifest says
     * `customer_data = "hashed"`. Never in the browser.
     */
    customer?: { emailSha256: string | null; phoneSha256: string | null };
  };
  /**
   * The shopper was shown a variant of an A/B test: its code, the variant's
   * key, and `app` for a test an app made (which reaches only that app).
   */
  experiment_exposed: { experiment: string; variant: string; app?: string };
  /**
   * One of your own blocks was seen: half of it in view, once a page. `block`
   * is the slot (`storefront.cart.summary`, `storefront.product.card`) or
   * `section:<handle>` for a section a merchant placed. `productId` names the
   * card, on a product card. Only your own pixels hear these.
   */
  app_block_viewed: { app: string; block: string; productId?: string };
  /** A link or button inside one of your own blocks was pressed. `href` is where it led, without its query. */
  app_block_clicked: { app: string; block: string; productId?: string; href?: string };
}

/** One thing that happened on the shop. */
export interface PixelEvent<N extends WebPixelEventName = WebPixelEventName> {
  /**
   * Unique to the event. A finished checkout's is `order-<id>`, the same in
   * your pixel's copy and the one the order sends your server, so count it once.
   */
  id: string;
  name: N;
  /** When it happened, as an ISO 8601 time. */
  at: string;
  /** True on a shop that takes only test payments: nobody paid. */
  test: boolean;
  /**
   * This browser, the same across visits while the shopper's answer stands,
   * hashed for your app alone: another app is told a different id for the same
   * person. Null in the copy an order sends from the server.
   */
  clientId: string | null;
  context: {
    /**
     * The page, without its query. A page of the shopper's own (an order, an
     * account, a return) is given as its route, such as `/orders/:id`.
     */
    path: string;
    /** What kind of page: `home`, `product`, `collection`, `cart` and so on. Null when unknown. */
    page: string | null;
  };
  data: PixelEventData[N];
}

export type AnyPixelEvent = { [N in WebPixelEventName]: PixelEvent<N> }[WebPixelEventName];

/** What the pixel is told once, before any event. */
export interface PixelInit {
  /** The shop's own host, such as orelle.mystoreware.com. */
  shop: string;
  /** The shop's id, the `storeId` your installation and the server copy name. */
  storeId: string;
  /** This app's slug and this pixel's handle. */
  app: string;
  pixel: string;
  /** The `settings` the pixel names, as the merchant filled them in. Null when unset. */
  settings: Record<string, string | number | boolean | null>;
  test: boolean;
}

export interface PixelApi {
  analytics: {
    /** Hear one event, or every event the manifest lists with `all_events`. */
    subscribe<N extends WebPixelEventName>(name: N, handler: (event: PixelEvent<N>) => void): void;
    subscribe(name: 'all_events', handler: (event: AnyPixelEvent) => void): void;
  };
  settings: PixelInit['settings'];
  init: PixelInit;
}

/** The two messages a pixel's worker is sent, in this order. */
export type PixelMessage = { t: 'init'; init: PixelInit } | { t: 'event'; event: AnyPixelEvent };

/** The protocol's name, on the message that hands the frame its port. */
export const PIXEL_CONNECT = 'storeware:pixel:connect';

interface WorkerScope {
  addEventListener(type: 'message', listener: (message: { data: unknown }) => void): void;
}

type Handler = (event: AnyPixelEvent) => void;

/**
 * Starts the pixel. Call it once, at the top of the pixel's code. `setup` runs
 * when Storeware hands over the shop's settings, and every event after that
 * reaches the handlers it subscribed.
 */
export function register(
  setup: (api: PixelApi) => void,
  scope: WorkerScope = globalThis as unknown as WorkerScope,
): void {
  const handlers = new Map<string, Handler[]>();
  let started = false;
  const waiting: AnyPixelEvent[] = [];

  const deliver = (event: AnyPixelEvent) => {
    for (const name of [event.name, 'all_events']) {
      for (const handler of handlers.get(name) ?? []) {
        // One handler that throws must not stop the next from hearing it.
        try {
          handler(event);
        } catch (error) {
          console.error(error);
        }
      }
    }
  };

  scope.addEventListener('message', ({ data }) => {
    const message = data as PixelMessage | null;
    if (!message || typeof message !== 'object') return;
    if (message.t === 'init' && !started) {
      started = true;
      const api: PixelApi = {
        analytics: {
          subscribe(name: string, handler: Handler) {
            handlers.set(name, [...(handlers.get(name) ?? []), handler]);
          },
        } as PixelApi['analytics'],
        settings: message.init.settings,
        init: message.init,
      };
      setup(api);
      for (const event of waiting.splice(0)) deliver(event);
    } else if (message.t === 'event') {
      if (started) deliver(message.event);
      else waiting.push(message.event);
    }
  });
}
