import { hostedAppOrigin, parseManifest } from '@storeware/plugin-sdk/manifest';
import {
  ApiError,
  applyManifest,
  uploadBundle,
  uploadEmbed,
  type ApplyResult,
  type SubmittedListing,
} from './api';
import type { Credentials } from './config';
import { bundleHostedApp, withRuntimeBundle } from './hosting';
import { bundlePixel, withPixelHashes } from './pixels';
import { bundleEmbed, withEmbedHashes } from './embeds';

/**
 * Shipping an app, apart from the terminal: `storeware app deploy` (a
 * production release, with a hosted app's code bundled and uploaded first)
 * and what to say about it and about `storeware app submit`.
 *
 * Shared by the commands and by `app_deploy` and `app_submit` in
 * `storeware mcp`, so a coding agent ships exactly what a person typing the
 * command would. What happens
 * along the way is handed to `onStep`, not printed, since nothing but
 * protocol may reach the MCP server's stdout.
 */

/** The calls a deploy makes, swapped for stubs in tests. */
export interface DeployApi {
  applyManifest: typeof applyManifest;
  uploadBundle: typeof uploadBundle;
  bundleHostedApp: typeof bundleHostedApp;
  bundlePixel: typeof bundlePixel;
  uploadEmbed: typeof uploadEmbed;
  bundleEmbed: typeof bundleEmbed;
}

const LIVE: DeployApi = {
  applyManifest,
  uploadBundle,
  bundleHostedApp,
  bundlePixel,
  uploadEmbed,
  bundleEmbed,
};

export interface Deployed {
  result: ApplyResult;
  slug: string;
  publish: boolean;
  hosted: { origin: string; sha256: string; bytes: number } | null;
  /** Each web pixel bundled and uploaded, with its gzipped size. None when absent. */
  pixels?: { handle: string; sha256: string; gzipped: number }[];
  /** Each embed bundled and uploaded to Storeware's CDN, with its gzipped size. */
  embeds?: { handle: string; sha256: string; gzipped: number }[];
}

/**
 * The code of an app Storeware hosts, uploaded, and the manifest text to send
 * with its hash in `runtime.bundle`.
 *
 * A bundle is kept under its app, so an app that does not exist yet is
 * registered first, as a draft naming no bundle, and the code follows. That
 * draft is the one release the server lets go without code; nobody can
 * install it, and the release sent straight after replaces it.
 */
async function deployHostedCode(
  credentials: Credentials,
  api: DeployApi,
  input: { folder: string; source: string; slug: string; main: string },
  onStep: (line: string) => void,
): Promise<{ source: string; sha256: string; bytes: number; registered: ApplyResult | null }> {
  onStep(`Bundling ${input.main}`);
  const bundle = await api.bundleHostedApp(input.folder, input.main);
  let registered: ApplyResult | null = null;
  const upload = () => api.uploadBundle(credentials, input.slug, bundle.sha256, bundle.bytes);
  try {
    await upload();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    registered = await api.applyManifest(credentials, withRuntimeBundle(input.source, null), false);
    onStep(`Registered ${registered.clientId} as a draft, to keep its code under.`);
    await upload();
  }
  return {
    source: withRuntimeBundle(input.source, bundle.sha256),
    sha256: bundle.sha256,
    bytes: bundle.bytes.byteLength,
    registered,
  };
}

/**
 * Sends the manifest as written as a production release. Parsed here first,
 * so an obvious mistake is caught without a round trip and without a
 * half-written registration.
 */
export async function deployApp(
  credentials: Credentials,
  input: { folder: string; source: string; publish: boolean },
  options: { onStep?: (line: string) => void; api?: DeployApi } = {},
): Promise<Deployed> {
  const api = options.api ?? LIVE;
  const onStep = options.onStep ?? (() => {});
  const manifest = parseManifest(input.source);
  const slug = manifest.app.slug;
  const hosted = manifest.runtime
    ? await deployHostedCode(
        credentials,
        api,
        { folder: input.folder, source: input.source, slug, main: manifest.runtime.main },
        onStep,
      )
    : null;
  // Each web pixel's code, uploaded the way a hosted bundle is, under the same
  // draft registration when the app is new.
  let source = hosted?.source ?? input.source;
  let registered = hosted?.registered ?? null;
  const pixels: NonNullable<Deployed['pixels']> = [];
  for (const pixel of manifest.web_pixels ?? []) {
    onStep(`Bundling pixel ${pixel.handle} from ${pixel.source}`);
    const bundle = await api.bundlePixel(input.folder, pixel.source);
    const upload = () => api.uploadBundle(credentials, slug, bundle.sha256, bundle.bytes);
    try {
      await upload();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404 || registered) throw error;
      registered = await api.applyManifest(credentials, input.source, false);
      onStep(`Registered ${registered.clientId} as a draft, to keep its pixels under.`);
      await upload();
    }
    pixels.push({ handle: pixel.handle, sha256: bundle.sha256, gzipped: bundle.gzipped });
  }
  if (pixels.length > 0) {
    source = withPixelHashes(source, Object.fromEntries(pixels.map((p) => [p.handle, p.sha256])));
  }
  // Each embed's code, uploaded to Storeware's CDN, the only place a shop page
  // loads it from, under the same draft registration when the app is new.
  const embeds: NonNullable<Deployed['embeds']> = [];
  for (const embed of manifest.extensions?.embeds ?? []) {
    onStep(`Bundling embed ${embed.handle} from ${embed.source}`);
    const bundle = await api.bundleEmbed(input.folder, embed.source);
    const upload = () => api.uploadEmbed(credentials, slug, bundle.sha256, bundle.bytes);
    try {
      await upload();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404 || registered) throw error;
      registered = await api.applyManifest(credentials, input.source, false);
      onStep(`Registered ${registered.clientId} as a draft, to keep its embeds under.`);
      await upload();
    }
    embeds.push({ handle: embed.handle, sha256: bundle.sha256, gzipped: bundle.gzipped });
  }
  if (embeds.length > 0) {
    source = withEmbedHashes(source, Object.fromEntries(embeds.map((e) => [e.handle, e.sha256])));
  }

  const sent = await api.applyManifest(credentials, source, input.publish);
  // The secret is handed over once, by whichever call registered the app.
  const clientSecret = sent.clientSecret ?? registered?.clientSecret;
  return {
    result: {
      ...sent,
      created: sent.created || registered?.created === true,
      ...(clientSecret ? { clientSecret } : {}),
    },
    slug,
    publish: input.publish,
    hosted: hosted
      ? { origin: hostedAppOrigin(slug), sha256: hosted.sha256, bytes: hosted.bytes }
      : null,
    pixels,
    embeds,
  };
}

/**
 * What to say about a deploy, a line each. Pure. `toPublish` is how to
 * publish it next time, in the words of whoever deployed it.
 */
export function deployLines(
  { result, publish, hosted, pixels = [], embeds = [] }: Deployed,
  toPublish = 'Add --publish when ready.',
): string[] {
  const lines = [
    result.created ? `Registered ${result.clientId}` : `Updated ${result.clientId}`,
    '',
    `  client_id      ${result.clientId}`,
  ];
  if (result.clientSecret) {
    lines.push(
      `  client_secret  ${result.clientSecret}`,
      '',
      '  The secret is shown once. Store it now; it cannot be read back.',
    );
  }
  lines.push(
    `  scopes         ${result.scopes.join(' ')}`,
    `  extensions     ${result.extensions}`,
    `  mcp tools      ${result.mcpTools}`,
  );
  if (result.release) {
    lines.push(
      `  release        ${result.release.version}${result.release.created ? '' : ' (unchanged, same bytes)'}`,
    );
  }
  if (hosted) {
    lines.push(
      `  hosted at      ${hosted.origin}`,
      `  code           ${hosted.sha256.slice(0, 12)} (${Math.ceil(hosted.bytes / 1024)} KB)`,
    );
  }
  for (const pixel of pixels) {
    lines.push(
      `  pixel          ${pixel.handle} ${pixel.sha256.slice(0, 12)} (${(pixel.gzipped / 1024).toFixed(1)} KB gzipped)`,
    );
  }
  for (const embed of embeds) {
    lines.push(
      `  embed          ${embed.handle} ${embed.sha256.slice(0, 12)} (${(embed.gzipped / 1024).toFixed(1)} KB gzipped, read by a person before merchants get it)`,
    );
  }
  if (result.removedScopes.length > 0) {
    lines.push('', `  Dropped since the last version: ${result.removedScopes.join(', ')}.`);
  }
  const shops = result.installations;
  if (shops && shops.advanced + shops.pending > 0) {
    lines.push('');
    if (shops.advanced > 0) {
      lines.push(
        `  ${shops.advanced} shop(s) now run this release: it reaches no further than before.`,
      );
    }
    if (shops.pending > 0) {
      lines.push(
        `  ${shops.pending} shop(s) keep the release they approved until their merchant approves this one,`,
        '  because it asks for more: a new scope, event, host, panel, tool or field.',
      );
    }
  }
  if (!publish) {
    lines.push('', `  This is a draft, so merchants cannot install it. ${toPublish}`);
  }
  if (hosted) {
    lines.push(
      '',
      '  Hosting is in beta. `storeware app logs --console` shows what the code logs.',
    );
  }
  return lines;
}

/** What to say once a listing is sent for review, a line each. Pure. */
export function submitLines(slug: string, sent: SubmittedListing, adminUrl: string): string[] {
  return [
    sent.state === 'published'
      ? `Listing version ${sent.version} of ${slug} is published. It needed no reviewer.`
      : `Listing version ${sent.version} of ${slug} is waiting for a reviewer.`,
    ...(typeof sent.queuePosition === 'number'
      ? [`  Place in the queue: ${sent.queuePosition}.`]
      : []),
    `  Follow it at ${adminUrl.replace(/\/$/, '')}/developer/${slug}/review`,
  ];
}
