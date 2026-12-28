import { z } from 'zod';
import { verifySignedRequest, type VerifyWebhookOptions } from './webhooks';

/**
 * What Storeware posts to your `[labels] url` when a shop buys its delivery
 * labels from your app.
 *
 * One address answers five actions, told apart by `action`. Every amount is in
 * the minor unit of the currency beside it (cents, pence, paise).
 *
 * | Action  | Asked when                               | Answer within |
 * | ------- | ---------------------------------------- | ------------- |
 * | `quote` | somebody asks what a label costs         | 10 seconds    |
 * | `buy`   | somebody buys one                        | 25 seconds    |
 * | `find`  | an answer to `buy` never arrived         | 10 seconds    |
 * | `void`  | a label is voided, then hourly if you say `pending` | 10 seconds |
 * | `track` | about every half hour while a parcel moves | 10 seconds  |
 *
 * The rule that matters most: `buy` is sent once for each `purchaseId`, and
 * never again. If your answer is lost, `find` is sent with the same
 * `purchaseId` until you say what happened. So write the purchase down under
 * its `purchaseId` BEFORE you call your carrier. Storeware stops waiting after
 * 25 seconds, and an app it hosts is stopped with the request.
 */
export type LabelsRequest =
  | LabelsQuoteRequest
  | LabelsBuyRequest
  | LabelsFindRequest
  | LabelsVoidRequest
  | LabelsTrackRequest;

interface LabelsRequestBase {
  storeId: string;
  /**
   * True on a development shop and wherever no real order is taken. Never buy
   * real postage for a request that says so: make a sample label.
   */
  test: boolean;
}

export interface LabelsQuoteRequest extends LabelsRequestBase {
  action: 'quote';
  shipment: LabelShipment;
}

export interface LabelsBuyRequest extends LabelsRequestBase {
  action: 'buy';
  /** Storeware's name for this one purchase. Yours to keep, and to find it by. */
  purchaseId: string;
  /** The `rate_id` you quoted. */
  rateId: string;
  /** The `service_id` you quoted. */
  serviceId: string;
  /** What the merchant agreed to. Refuse rather than bill more than this. */
  price: { amount: number; currency: string };
  shipment: LabelShipment;
}

export interface LabelsFindRequest extends LabelsRequestBase {
  action: 'find';
  purchaseId: string;
  /** Your `label_id`, when you have already given one. */
  labelId: string | null;
}

export interface LabelsVoidRequest extends LabelsRequestBase {
  action: 'void';
  purchaseId: string;
  labelId: string;
}

export interface LabelsTrackRequest extends LabelsRequestBase {
  action: 'track';
  purchaseId: string;
  labelId: string;
  trackingNumber: string;
}

/** One parcel: where from, where to, what it is. */
export interface LabelShipment {
  /** The order's number, as the merchant reads it. Print it as the reference. */
  orderNumber: string;
  from: LabelAddress;
  to: LabelAddress;
  parcel: {
    lengthMm: number;
    widthMm: number;
    heightMm: number;
    /** Packed, box included. */
    weightGrams: number;
  };
  /** What was asked for. Leave out any service that cannot do it. */
  options: {
    /** Declared value to insure, in `insuranceCurrency`. */
    insuranceAmount: number | null;
    insuranceCurrency: string;
    signature: 'standard' | 'adult' | null;
  };
  /** Null for a parcel that crosses no customs border. */
  customs: LabelCustoms | null;
  /** The file the shop prints. Send another kind only if you cannot make it. */
  labelFormat: 'PDF_4x6' | 'PDF' | 'PDF_A4' | 'PDF_A6' | 'PNG' | 'ZPLII';
}

export interface LabelAddress {
  name: string;
  company: string | null;
  line1: string;
  line2: string | null;
  city: string;
  region: string | null;
  postalCode: string | null;
  /** ISO 3166-1 alpha-2. */
  country: string;
  phone: string | null;
  email: string | null;
}

export interface LabelCustoms {
  contentsType: 'merchandise' | 'gift' | 'sample' | 'return_merchandise';
  nonDelivery: 'return' | 'abandon';
  /** Who certifies the declaration. */
  signer: string;
  incoterm: 'DDU' | 'DDP';
  items: {
    description: string;
    quantity: number;
    /** For the whole line, not one unit. */
    netWeightGrams: number;
    /** For the whole line. */
    valueAmount: number;
    valueCurrency: string;
    originCountry: string;
    tariffNumber: string | null;
  }[];
}

const webAddress = z
  .string()
  .max(2000)
  .refine(
    (value) => {
      try {
        return new URL(value).protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'must be an https address' },
  );

const message = z.string().trim().min(1).max(300);

/**
 * One way to send the parcel. `service_id` is yours and stable, such as
 * `express`. `rate_id` names this one price, and comes back to you in `buy`.
 *
 * If your app also answers `[checkout.delivery_rates]`, give both the same id:
 * the service the shopper paid for is then the one ticked for the merchant.
 */
export const labelService = z.object({
  rate_id: z.string().trim().min(1).max(100),
  service_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'letters, digits, _ and -, up to 64'),
  name: z.string().trim().min(1).max(80),
  /** The delivery company, as a person knows it. */
  carrier: z.string().trim().min(1).max(60),
  /** What the merchant pays you or your carrier for it, all in. */
  amount: z.number().int().min(0).max(100_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/, 'an ISO 4217 code, upper case'),
  /** Working days until it arrives. */
  days: z.number().int().min(0).max(365).optional(),
});

/**
 * Your answer to `quote`: up to 20 services. With none, say why in `message`,
 * which the merchant reads.
 */
export const labelsQuoteAnswer = z.object({
  services: z.array(labelService).max(20),
  message: message.optional(),
});

/** The largest label file Storeware keeps, before base64. */
export const LABEL_FILE_MAX_BYTES = 5 * 1024 * 1024;

const bought = z
  .object({
    status: z.literal('bought'),
    /** Your name for the label. `void` and `track` are asked with it. */
    label_id: z.string().trim().min(1).max(200),
    /** Required: it is what the buyer is sent and what the parcel is known by. */
    tracking_number: z.string().trim().min(1).max(100),
    tracking_url: webAddress.optional(),
    /** Where the file is, or the file itself in `label_base64`. One of them. */
    label_url: webAddress.optional(),
    label_base64: z
      .string()
      .min(1)
      .max(Math.ceil(LABEL_FILE_MAX_BYTES / 3) * 4)
      .optional(),
    /** For a parcel going abroad. Keep the address working for a month. */
    commercial_invoice_url: webAddress.optional(),
  })
  .refine((label) => (label.label_url === undefined) !== (label.label_base64 === undefined), {
    message: 'send label_url or label_base64, one of them',
  });

/** Agreed to and not ready: Storeware asks again with `find`. */
const pending = z.object({ status: z.literal('pending') });

/** Nothing was bought and nothing will be. `message` is shown to the merchant. */
const refused = z.object({ status: z.literal('refused'), message });

/**
 * Your answer to `buy`.
 *
 * Answer `refused` only when you are certain no label exists. An error, a
 * timeout or an answer that does not parse all mean "nobody knows": the label
 * is kept waiting and you are asked with `find`.
 */
export const labelsBuyAnswer = z.union([bought, pending, refused]);

/**
 * Your answer to `find`: the same, or `not_found` when no purchase was ever
 * recorded under that `purchaseId`. After a day of `not_found` the merchant is
 * told it failed, and may buy another.
 */
export const labelsFindAnswer = z.union([
  bought,
  pending,
  refused,
  z.object({ status: z.literal('not_found') }),
]);

/**
 * Your answer to `void`. Say `pending` while the carrier decides, and you are
 * asked again hourly, so answer the same label the same way each time.
 */
export const labelsVoidAnswer = z.object({
  status: z.enum(['voided', 'pending', 'refused']),
  message: message.optional(),
});

/** What can happen to a parcel, in Storeware's words. */
export const LABEL_EVENT_TYPES = [
  'in_transit',
  'out_for_delivery',
  'ready_for_pickup',
  'failed_attempt',
  'delivered',
  'returned',
] as const;

export const labelTrackEvent = z.object({
  type: z.enum(LABEL_EVENT_TYPES),
  /** ISO 8601 with an offset, such as `2027-01-04T09:30:00Z`. */
  at: z.string().datetime({ offset: true }),
  /** Your or your carrier's name for the scan, the same every time you send it. */
  id: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  location: z.string().trim().max(200).optional(),
});

/**
 * Your answer to `track`: where the parcel is, and everything that has
 * happened to it, in any order. Send the whole history each time. An event
 * already recorded is not recorded, or emailed, twice.
 */
export const labelsTrackAnswer = z.object({
  status: z.enum(['pre_transit', 'in_transit', 'delivered', 'returned', 'failed', 'unknown']),
  events: z.array(labelTrackEvent).max(200),
});

export type LabelService = z.infer<typeof labelService>;
export type LabelsQuoteAnswer = z.input<typeof labelsQuoteAnswer>;
export type LabelsBuyAnswer = z.input<typeof labelsBuyAnswer>;
export type LabelsFindAnswer = z.input<typeof labelsFindAnswer>;
export type LabelsVoidAnswer = z.input<typeof labelsVoidAnswer>;
export type LabelTrackEvent = z.infer<typeof labelTrackEvent>;
export type LabelsTrackAnswer = z.input<typeof labelsTrackAnswer>;

/**
 * Verifies a labels request and returns what was asked.
 *
 * Signed with your installation's secret as the kind `labels`, so nothing
 * signed for another of your endpoints can be replayed here. A request can be
 * replayed at this one inside its five minutes, which is the other reason to
 * keep purchases by `purchaseId`: the second `buy` with an id you know must
 * return the first one's label.
 */
export function verifyLabelsRequest(options: VerifyWebhookOptions): Promise<LabelsRequest> {
  return verifySignedRequest<LabelsRequest>({ ...options, kind: 'labels' });
}
