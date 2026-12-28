import { describe, expect, it } from 'vitest';
import { searchAnswer, suggestAnswer, verifySearchRequest, verifySuggestRequest } from './search';
import { signRequest } from './testing';
import { WebhookVerificationError } from './webhooks';

/**
 * The search door: a request signed as `search` or `suggest` verifies only at
 * its own endpoint, and an answer is held to what Storeware reads, so an app
 * can check its own before sending it.
 */

const secret = 'whsec_test';
const ID = '5f0c3e1a-9d2b-4c7e-8a11-0c2d3e4f5a6b';

describe('verifying', () => {
  it('accepts a search signed as search, and refuses it signed as suggest', async () => {
    const rawBody = JSON.stringify({ storeId: 's', query: 'boots', limit: 24 });
    const asSearch = await signRequest({ secret, kind: 'search', body: rawBody });
    await expect(
      verifySearchRequest({ secret, rawBody, signatureHeader: asSearch }),
    ).resolves.toMatchObject({ query: 'boots' });
    await expect(
      verifySuggestRequest({ secret, rawBody, signatureHeader: asSearch }),
    ).rejects.toBeInstanceOf(WebhookVerificationError);

    const asSuggest = await signRequest({ secret, kind: 'suggest', body: rawBody });
    await expect(
      verifySuggestRequest({ secret, rawBody, signatureHeader: asSuggest }),
    ).resolves.toMatchObject({ limit: 24 });
  });
});

describe('the answer', () => {
  it('takes ids, facets, a correction and a path on the shop', () => {
    const answer = searchAnswer.parse({
      products: [ID],
      correction: 'boots',
      redirect: '/collections/boots',
      facets: [{ name: 'size', label: 'Size', values: [{ value: '9', label: '9', count: 2 }] }],
    });
    expect(answer.products).toEqual([ID]);
    expect(searchAnswer.parse({}).products).toEqual([]);
  });

  it('refuses a price, an id that is not a product id, or a redirect off the shop', () => {
    expect(searchAnswer.safeParse({ products: [ID], price: 100 }).success).toBe(false);
    expect(searchAnswer.safeParse({ products: ['boots-1'] }).success).toBe(false);
    for (const redirect of [
      'https://x.example/',
      '//x.example/',
      '/\\x.example',
      'boots',
      '/.//x.example',
      '/..//x.example',
      '/a/..//x.example',
      '/%2e//x.example',
    ]) {
      expect(searchAnswer.safeParse({ redirect }).success).toBe(false);
    }
  });

  it('holds a search to 48 products and a suggestion to 10', () => {
    expect(searchAnswer.safeParse({ products: Array(49).fill(ID) }).success).toBe(false);
    expect(suggestAnswer.safeParse({ products: Array(10).fill(ID) }).success).toBe(true);
    expect(suggestAnswer.safeParse({ products: Array(11).fill(ID) }).success).toBe(false);
  });
});
