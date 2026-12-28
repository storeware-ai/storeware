import {
  verifySignedRequest,
  WebhookVerificationError,
  type VerifyWebhookOptions,
} from './webhooks';

/**
 * What Storeware posts to a storefront block endpoint.
 *
 * `context` carries what the shop front knows about the page, such as the
 * product handle on a product page. Everything in it came from a shopper's
 * browser, so treat it as input, not as a fact.
 */
export interface StorefrontBlockRequest {
  block: string;
  storeId: string;
  context: Record<string, string>;
  /**
   * What is in the shopper's basket, on `storefront.cart.summary` only. Never
   * who the shopper is: no name, no email, no address, no basket id. Absent
   * when the basket could not be read for this shopper.
   */
  basket?: BlockBasket;
  /** The products on the page, on `storefront.product.card` only. */
  products?: { id: string; handle: string }[];
}

/** A basket as a `storefront.cart.summary` block is told it. Amounts are in minor units. */
export interface BlockBasket {
  currency: string;
  /** What the lines cost together, before delivery, tax and discounts. */
  subtotalAmount: number;
  lines: {
    productId: string;
    variantId: string;
    title: string;
    variantTitle: string | null;
    quantity: number;
    unitAmount: number;
    /** `unitAmount` times `quantity`. */
    lineAmount: number;
  }[];
}

/**
 * What Storeware posts for `storefront.product.card`: every card on one page,
 * at most 48, in one request. Answer with `productCards(...)` from
 * `@storeware/plugin-sdk/components`.
 */
export interface ProductCardsRequest {
  block: 'storefront.product.card';
  storeId: string;
  context: Record<string, string>;
  products: { id: string; handle: string }[];
}

/**
 * What Storeware posts for one of your `[[extensions.sections]]`, which a
 * merchant placed on a page in the page editor.
 *
 * Signed exactly like a block, as the kind `block`, so one endpoint can serve
 * both: a section request carries `section` (the handle you declared) and no
 * `block`, and also arrives with the header `x-storeware-section`.
 */
export interface StorefrontSectionRequest {
  section: string;
  storeId: string;
  context: Record<string, string>;
}

/**
 * Verifies a storefront block request and returns what it asked for.
 *
 * The secret is the one your app received when the merchant installed it, the
 * same one webhooks use. A block request is signed as a block, so a webhook
 * replayed at this endpoint fails, and so does a block request replayed at
 * your webhook endpoint.
 */
export function verifyBlockRequest(
  options: VerifyWebhookOptions,
): Promise<StorefrontBlockRequest & { section?: string }> {
  return verifySignedRequest<StorefrontBlockRequest & { section?: string }>({
    ...options,
    kind: 'block',
  });
}

/**
 * Verifies a section request and returns what it asked for.
 *
 * Refuses a block request, so an endpoint meant for sections never draws a
 * block by mistake. To serve both from one URL, call `verifyBlockRequest` and
 * look for `section` in what it returns.
 */
export async function verifySectionRequest(
  options: VerifyWebhookOptions,
): Promise<StorefrontSectionRequest> {
  const request = await verifySignedRequest<Partial<StorefrontSectionRequest>>({
    ...options,
    kind: 'block',
  });
  if (typeof request.section !== 'string') {
    throw new WebhookVerificationError('not a section request');
  }
  return request as StorefrontSectionRequest;
}

/**
 * Verifies a `storefront.product.card` request and returns the products it
 * names. Signed as a block, so one endpoint can serve both; this refuses a
 * request for any other slot.
 */
export async function verifyProductCardsRequest(
  options: VerifyWebhookOptions,
): Promise<ProductCardsRequest> {
  const request = await verifySignedRequest<Partial<ProductCardsRequest>>({
    ...options,
    kind: 'block',
  });
  if (request.block !== 'storefront.product.card' || !Array.isArray(request.products)) {
    throw new WebhookVerificationError('not a product cards request');
  }
  return request as ProductCardsRequest;
}
