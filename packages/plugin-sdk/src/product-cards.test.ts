import { describe, expect, it } from 'vitest';
import { verifyProductCardsRequest } from './blocks';
import { MAX_PRODUCT_CARDS, parseProductCards, productCards } from './components';
import { ManifestError, parseManifest } from './manifest';
import { signRequest } from './testing';
import { WebhookVerificationError } from './webhooks';

/**
 * Product cards: what an app may say on a shop's cards, and how it is asked.
 * Storeware runs the same check on every answer, so what passes here is what
 * the shop draws.
 */

const ID = '11111111-1111-4111-8111-111111111111';

describe('a product cards answer', () => {
  it('holds a badge and a note per product', () => {
    expect(
      productCards({ [ID]: { badge: { text: 'Well rated', tone: 'success' }, note: 'Rated 4.6' } }),
    ).toEqual({
      cards: { [ID]: { badge: { text: 'Well rated', tone: 'success' }, note: 'Rated 4.6' } },
    });
  });

  it('refuses anything else on a card, a long badge, and more than a page of cards', () => {
    expect(parseProductCards({ cards: { [ID]: { heading: 'x' } } }).ok).toBe(false);
    expect(parseProductCards({ cards: { [ID]: { badge: { text: 'x'.repeat(25) } } } }).ok).toBe(
      false,
    );
    const many = Object.fromEntries(
      Array.from({ length: MAX_PRODUCT_CARDS + 1 }, (_, index) => [`p${index}`, { note: 'n' }]),
    );
    expect(parseProductCards({ cards: many }).ok).toBe(false);
    expect(() => productCards({ [ID]: { note: '' } })).toThrow(/cannot be drawn/);
  });
});

describe('declaring the slot', () => {
  const manifest = (format: string) => `
[app]
slug = "cards"
name = "Cards"
description = "Says things on cards."
homepage_url = "https://cards.example.com"
url = "https://cards.example.com/app"

[oauth]
scopes = ["products:read"]

[[extensions.storefront]]
block = "storefront.product.card"
url = "https://cards.example.com/cards"
${format}
`;

  it('needs components, which the shop draws itself', () => {
    expect(() => parseManifest(manifest(''))).toThrow(ManifestError);
    expect(() => parseManifest(manifest('format = "html"'))).toThrow(/components only/);
    expect(parseManifest(manifest('format = "components"')).extensions?.storefront).toHaveLength(1);
  });
});

describe('a product cards request', () => {
  const signed = async (body: unknown) => {
    const rawBody = JSON.stringify(body);
    return {
      secret: 'secret',
      rawBody,
      signatureHeader: await signRequest({ secret: 'secret', body: rawBody, kind: 'block' }),
    };
  };

  it('names the products on the page', async () => {
    const request = await verifyProductCardsRequest(
      await signed({
        block: 'storefront.product.card',
        storeId: 's',
        context: {},
        products: [{ id: ID, handle: 'bowl' }],
      }),
    );
    expect(request.products).toEqual([{ id: ID, handle: 'bowl' }]);
  });

  it('refuses a request for any other slot', async () => {
    await expect(
      verifyProductCardsRequest(
        await signed({ block: 'storefront.cart.summary', storeId: 's', context: {} }),
      ),
    ).rejects.toThrow(WebhookVerificationError);
  });
});
