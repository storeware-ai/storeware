import { describe, expect, it } from 'vitest';
import {
  labelsBuyAnswer,
  labelsFindAnswer,
  labelsQuoteAnswer,
  labelsTrackAnswer,
  labelsVoidAnswer,
  verifyLabelsRequest,
} from './labels';
import { verifyRatesRequest } from './rates';
import { signRequest } from './testing';
import { WebhookVerificationError } from './webhooks';

/**
 * The labels door: a request signed as `labels` verifies only here, and each
 * answer is held to what Storeware reads, so an app can check its own first.
 */

const secret = 'whsec_test';
const service = {
  rate_id: 'r1',
  service_id: 'express',
  name: 'Express',
  carrier: 'Example Post',
  amount: 1250,
  currency: 'GBP',
};
const label = { status: 'bought', label_id: 'l1', tracking_number: 'EX1' };

describe('verifying', () => {
  it('accepts what was signed as labels, and nothing signed for another door', async () => {
    const rawBody = JSON.stringify({ action: 'find', purchaseId: 'p1' });
    const signatureHeader = await signRequest({ secret, kind: 'labels', body: rawBody });
    await expect(verifyLabelsRequest({ secret, rawBody, signatureHeader })).resolves.toMatchObject({
      action: 'find',
      purchaseId: 'p1',
    });
    await expect(verifyRatesRequest({ secret, rawBody, signatureHeader })).rejects.toBeInstanceOf(
      WebhookVerificationError,
    );
    const asRates = await signRequest({ secret, kind: 'rates', body: rawBody });
    await expect(
      verifyLabelsRequest({ secret, rawBody, signatureHeader: asRates }),
    ).rejects.toBeInstanceOf(WebhookVerificationError);
  });
});

describe('the answer to quote', () => {
  it('takes up to 20 services, or none with a reason', () => {
    expect(labelsQuoteAnswer.safeParse({ services: Array(20).fill(service) }).success).toBe(true);
    expect(labelsQuoteAnswer.safeParse({ services: Array(21).fill(service) }).success).toBe(false);
    expect(labelsQuoteAnswer.parse({ services: [], message: 'Too heavy.' }).message).toBe(
      'Too heavy.',
    );
  });

  it('refuses a price that is not whole minor units, or a currency not in capitals', () => {
    for (const wrong of [{ amount: 12.5 }, { amount: -1 }, { currency: 'gbp' }]) {
      expect(labelsQuoteAnswer.safeParse({ services: [{ ...service, ...wrong }] }).success).toBe(
        false,
      );
    }
  });
});

describe('the answer to buy and find', () => {
  it('needs the file one way and not both, and a tracking number', () => {
    const url = { label_url: 'https://labels.example.com/1.pdf' };
    const base64 = { label_base64: 'JVBERi0=' };
    expect(labelsBuyAnswer.safeParse({ ...label, ...url }).success).toBe(true);
    expect(labelsBuyAnswer.safeParse({ ...label, ...base64 }).success).toBe(true);
    expect(labelsBuyAnswer.safeParse(label).success).toBe(false);
    expect(labelsBuyAnswer.safeParse({ ...label, ...url, ...base64 }).success).toBe(false);
    expect(
      labelsBuyAnswer.safeParse({ ...label, ...url, tracking_number: undefined }).success,
    ).toBe(false);
  });

  it('refuses a link that is not https', () => {
    for (const label_url of ['http://x.example/1.pdf', 'javascript:alert(1)', 'label.pdf']) {
      expect(labelsBuyAnswer.safeParse({ ...label, label_url }).success).toBe(false);
    }
  });

  it('asks a refusal to say why, and lets only find say there is no such purchase', () => {
    expect(labelsBuyAnswer.safeParse({ status: 'refused' }).success).toBe(false);
    expect(labelsBuyAnswer.safeParse({ status: 'not_found' }).success).toBe(false);
    expect(labelsFindAnswer.parse({ status: 'not_found' })).toEqual({ status: 'not_found' });
  });
});

describe('the answers to void and track', () => {
  it('takes only the words Storeware knows', () => {
    expect(labelsVoidAnswer.safeParse({ status: 'pending' }).success).toBe(true);
    expect(labelsVoidAnswer.safeParse({ status: 'maybe' }).success).toBe(false);
    const event = { type: 'delivered', at: '2027-01-04T09:30:00+05:30' };
    expect(labelsTrackAnswer.safeParse({ status: 'delivered', events: [event] }).success).toBe(
      true,
    );
    expect(
      labelsTrackAnswer.safeParse({
        status: 'delivered',
        events: [{ ...event, at: '2027-01-04' }],
      }).success,
    ).toBe(false);
  });
});
