import { z } from 'zod';
import { verifySignedRequest, type VerifyWebhookOptions } from './webhooks';

/**
 * What Storeware posts to your `[search] url` when a shopper searches the
 * shop, and to `suggest_url` while they type in its search box.
 *
 * Nothing in it says who is searching: no customer, no address, no cookie.
 * You are told what was asked and how many products the shop will show.
 *
 * Answer a search within 600 ms and a suggestion within 250 ms, in at most
 * 32 KB. If you are slower, fail, or answer with something that does not
 * parse, the shop's own search answers instead, and the shopper never knows.
 */
export interface SearchRequest {
  storeId: string;
  /** What the shopper typed, trimmed, at most 200 characters. */
  query: string;
  /** How many products the shop will show. Send at most this many. */
  limit: number;
  /** The language the shop is shown in, such as `en-GB`, when known. */
  locale: string | null;
  /** The currency the shop shows prices in, upper case, when known. */
  currency: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A product, by its Storeware id. */
const productId = z.string().regex(UUID, 'must be a Storeware product id');

/**
 * Where to send the shopper instead of a results page: a path on the shop
 * itself, such as `/collections/boots`. Never another site.
 */
export const shopPath = z
  .string()
  .max(500)
  .refine(isShopPath, { message: 'must be a path on the shop, starting with a single /' });

/**
 * Whether a path stays on the shop once a browser has resolved it. Checked on
 * the path as sent and as resolved: `/.//elsewhere.example` and
 * `/%2e//elsewhere.example` resolve to `//elsewhere.example`, another site.
 */
function isShopPath(path: string): boolean {
  const unsafe = (value: string) =>
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(value);
  if (unsafe(path)) return false;
  try {
    const base = 'https://shop.invalid';
    const url = new URL(path, base);
    return url.origin === base && !unsafe(`${url.pathname}${url.search}${url.hash}`);
  } catch {
    return false;
  }
}

/** One way to narrow the results, with how many products each value has. */
export const searchFacet = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be lower_snake_case'),
    label: z.string().trim().min(1).max(60),
    values: z
      .array(
        z
          .object({
            value: z.string().trim().min(1).max(100),
            label: z.string().trim().min(1).max(100),
            count: z.number().int().min(0),
          })
          .strict(),
      )
      .max(30),
  })
  .strict();

/**
 * Your answer to a search. Every part is optional. If nothing you name can
 * be shown and you send no redirect, the shop's own search answers instead.
 *
 * - `products`: ids in the order to show them. Storeware fills in each
 *   product's title, price, stock and picture itself, from the shop, so a
 *   wrong price can never come from you. An id the shop does not sell is
 *   left out.
 * - `facets`: ways to narrow the results, handed to the shop front.
 * - `correction`: what you searched for instead, when you fixed a spelling.
 * - `redirect`: a path on the shop to send the shopper to instead.
 */
export const searchAnswer = z
  .object({
    products: z.array(productId).max(48).default([]),
    facets: z.array(searchFacet).max(10).optional(),
    correction: z.string().trim().min(1).max(200).optional(),
    redirect: shopPath.optional(),
  })
  .strict();

/** Your answer while a shopper types: up to 10 product ids, in order. */
export const suggestAnswer = z
  .object({
    products: z.array(productId).max(10).default([]),
  })
  .strict();

export type SearchFacet = z.infer<typeof searchFacet>;
export type SearchAnswer = z.input<typeof searchAnswer>;
export type SuggestAnswer = z.input<typeof suggestAnswer>;

/**
 * Verifies a search request and returns what was asked.
 *
 * Signed with your installation's secret as the kind `search`, so nothing
 * signed for another of your endpoints can be replayed here.
 */
export function verifySearchRequest(options: VerifyWebhookOptions): Promise<SearchRequest> {
  return verifySignedRequest<SearchRequest>({ ...options, kind: 'search' });
}

/** The same for `suggest_url`, signed as the kind `suggest`. */
export function verifySuggestRequest(options: VerifyWebhookOptions): Promise<SearchRequest> {
  return verifySignedRequest<SearchRequest>({ ...options, kind: 'suggest' });
}
