import { watch } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { strictTemplates } from '@storeware/theme-schema';
import { checkThemeSheet, designContract } from '@storeware/theme-schema/sheet';
import {
  ApiError,
  addThemePreview,
  attachThemeAssets,
  createThemeListing,
  draftThemeVersion,
  listMyThemeListings,
  publishThemeVersion,
  updateThemeListing,
  withdrawThemeVersion,
  type AttachedThemeAssets,
  type ThemeListing,
  type ThemeListingEdit,
  type ThemePrices,
  type ThemeVersionBody,
} from './api';
import type { Args } from './args';
import type { CommandId } from './commands';
import { loadConfig, requireCredentials, type Credentials } from './config';
import {
  KNOWN_THEME_FILE_VERSION,
  ThemeError,
  printable,
  readThemeFile,
  reportLines,
  validateTheme,
  type ThemeProblem,
} from './theme';

/**
 * The theme marketplace from a terminal: a developer's listings, and releasing
 * a theme folder as the next version of one.
 *
 * Beside `./theme` rather than inside it, because the two are different
 * nouns. Those commands move ONE shop's own look between a file and that
 * shop; these put a design in front of every shop, under a developer's name,
 * and the rules are stricter in the way that matters: a listing is read with
 * `strictTemplates` and `thirdParty: true`, the same call the publish route
 * makes, where a shop's own import is read forgivingly.
 *
 * ## A theme folder
 *
 *     theme.json     the theme file, as `theme pull` writes it
 *     assets/        pictures the layout names: `asset:hero` is `assets/hero.webp`
 *     previews/      screenshots for the catalogue card, eight at most, by name
 *     theme.css      your own stylesheet over the design `art.theme` names
 *
 * A picture may also travel inside `theme.json`, in an `assets` map keyed
 * `asset:name` with base64 bytes, a width and a height, which is the shape the
 * assets route reads. A file in `assets/` is the same thing written the way a
 * person keeps pictures, and this CLI builds that map from it.
 */

const out = (text: string) => process.stdout.write(`${text}\n`);

/*
 * The marketplace's bounds, restated from `@storeware/core` because this
 * package must not depend on it (`./theme` gives the full argument). They are
 * checked here so a folder that cannot be sent is refused before a version
 * number is spent on it; the server checks them again and its answer wins.
 */
/** `MAX_THEME_ASSETS`. */
export const MAX_PICTURES = 24;
/** `MAX_THEME_ASSET_BYTES`. */
export const MAX_PICTURE_BYTES = 2 * 1024 * 1024;
/** `MAX_THEME_ASSET_TOTAL_BYTES`. */
export const MAX_PICTURE_TOTAL_BYTES = 8 * 1024 * 1024;
/** `MAX_THEME_PREVIEWS`. */
export const MAX_PREVIEWS = 8;
/** Four megabytes of base64 on the previews route, which is three of picture. */
export const MAX_PREVIEW_BYTES = 3 * 1024 * 1024;
/** The versions route's bound on a release note. */
const MAX_NOTE = 2000;

/** How a band names a picture the theme carries. `isThemeAssetKey` in core. */
const ASSET_KEY = /^asset:[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ASSET_KEY_LENGTH = 48;

export const isAssetKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_ASSET_KEY_LENGTH && ASSET_KEY.test(value);

/** The picture types a theme may carry, by extension. No SVG, on purpose. */
const PICTURE_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// ---------------------------------------------------------------------------
// Reading a picture's size
// ---------------------------------------------------------------------------

export interface Dimensions {
  width: number;
  height: number;
}

const be16 = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
const be32 = (b: Uint8Array, at: number) =>
  ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const le16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const le24 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);

/**
 * A picture's width and height, read from its first bytes.
 *
 * The same four readers as `marketplace/dimensions.ts` in core, which measures
 * every picture again on arrival and keeps its own answer. The assets route
 * needs a width and a height for each picture all the same, so the CLI sends
 * the true ones rather than a guess the server then has to correct. Null for a
 * format these do not read, which is AVIF.
 */
export function measure(bytes: Uint8Array): Dimensions | null {
  const size = png(bytes) ?? gif(bytes) ?? webp(bytes) ?? jpeg(bytes);
  if (!size || size.width <= 0 || size.height <= 0) return null;
  return size;
}

function png(b: Uint8Array): Dimensions | null {
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || !magic.every((byte, at) => b[at] === byte)) return null;
  return { width: be32(b, 16), height: be32(b, 20) };
}

function gif(b: Uint8Array): Dimensions | null {
  if (b.length < 10 || b[0] !== 0x47 || b[1] !== 0x49 || b[2] !== 0x46) return null;
  return { width: le16(b, 6), height: le16(b, 8) };
}

function webp(b: Uint8Array): Dimensions | null {
  if (b.length < 30) return null;
  const tag = (at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') return null;

  const chunk = tag(12);
  if (chunk === 'VP8X') return { width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
  if (chunk === 'VP8L') {
    const packed = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8 ') return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
  return null;
}

function jpeg(b: Uint8Array): Dimensions | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;

  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = b[at + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const frame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) return { width: be16(b, at + 7), height: be16(b, at + 5) };

    const length = be16(b, at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

// ---------------------------------------------------------------------------
// A theme file, as a version
// ---------------------------------------------------------------------------

/**
 * A theme file as the body of a new version.
 *
 * Field for field: `templates` is the version's `layout`, and `tokens`, `art`,
 * `chrome` and `copy` keep their names. What a theme file carries beside them
 * (`storeware`, `version`, `name`, `store`, `exportedAt`, `assets`) describes
 * the file rather than the design, so none of it is part of a version: the
 * listing has the name, and pictures go to their own route.
 *
 * A token that is not a string is left out rather than sent, because the route
 * refuses the whole body over one, and `theme validate` has already said it is
 * not a value a shop can set.
 */
export function versionBody(file: Record<string, unknown>, releaseNote?: string): ThemeVersionBody {
  const tokens: Record<string, string> = {};
  if (isRecord(file.tokens)) {
    for (const [name, value] of Object.entries(file.tokens)) {
      if (typeof value === 'string') tokens[name] = value;
    }
  }

  const note = releaseNote?.trim();

  return {
    tokens,
    art: isRecord(file.art) ? file.art : {},
    chrome: isRecord(file.chrome) ? file.chrome : {},
    layout: isRecord(file.templates) ? file.templates : {},
    copy: isRecord(file.copy) ? file.copy : {},
    ...(note ? { releaseNote: note } : {}),
  };
}

/**
 * Every picture key the layout names, in the order it names them.
 *
 * Looked for where core's reader looks: a band's own settings and its blocks'
 * settings. Only these are sent, so a picture left in `assets/` from an
 * earlier design does not travel into every shop that installs this one.
 */
export function pictureKeys(templates: unknown): string[] {
  const keys = new Set<string>();
  if (!isRecord(templates)) return [];

  const collect = (values: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(values)) {
      if (name !== 'blocks' && isAssetKey(value)) keys.add(value);
    }
  };

  for (const bands of Object.values(templates)) {
    if (!Array.isArray(bands)) continue;
    for (const band of bands) {
      if (!isRecord(band)) continue;
      collect(band);
      if (Array.isArray(band.blocks)) {
        for (const block of band.blocks) if (isRecord(block)) collect(block);
      }
    }
  }

  return [...keys];
}

/**
 * The band copy, checked for the shape the versions route takes: language,
 * then band id, then setting, then text. A wrong shape there is refused with
 * the whole body, so it is said here with an address instead.
 */
export function copyShapeProblems(copy: unknown): ThemeProblem[] {
  if (copy === undefined) return [];
  if (!isRecord(copy)) {
    return [{ at: 'copy', says: 'Band copy is an object keyed by language.' }];
  }

  const problems: ThemeProblem[] = [];
  for (const [locale, bands] of Object.entries(copy)) {
    if (!isRecord(bands)) {
      problems.push({ at: `copy.${locale}`, says: 'Each language is an object keyed by band id.' });
      continue;
    }
    for (const [band, settings] of Object.entries(bands)) {
      if (!isRecord(settings)) {
        problems.push({
          at: `copy.${locale}.${band}`,
          says: 'Each band is an object of setting names and their words.',
        });
        continue;
      }
      for (const [setting, text] of Object.entries(settings)) {
        if (typeof text !== 'string') {
          problems.push({ at: `copy.${locale}.${band}.${setting}`, says: 'Copy is text.' });
        }
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// A theme folder
// ---------------------------------------------------------------------------

/** One picture the version will carry, ready for the assets route. */
export interface CarriedPicture {
  key: string;
  contentType: string;
  /** Base64. */
  data: string;
  bytes: number;
  width: number;
  height: number;
  alt?: string;
  /** Where it came from, for the report: a file in `assets/`, or `theme.json`. */
  from: string;
}

export interface PreviewPicture {
  file: string;
  contentType: string;
  /** Base64. */
  data: string;
  bytes: number;
}

export interface ThemeFolder {
  /** The theme file. */
  path: string;
  body: Omit<ThemeVersionBody, 'releaseNote'>;
  pictures: CarriedPicture[];
  /** The screenshots to send, eight at most. */
  previews: PreviewPicture[];
  /** Screenshots past the eighth, which are not sent. */
  previewsLeft: string[];
  /**
   * The `theme.css` beside the file, checked as the platform checks it: its
   * size as written, its size as every shopper downloads it, and the design
   * it is written over. Null when there is none.
   */
  stylesheet: { bytes: number; linkedBytes: number; design: string } | null;
  /** What would make the platform refuse to publish this. Nothing is sent while any remain. */
  problems: ThemeProblem[];
  /** What it accepts while changing or ignoring. */
  warnings: ThemeProblem[];
}

const base64Bytes = (data: string) => {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
};

async function filesIn(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en'));
  } catch {
    return [];
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A picture carried inline in `theme.json`, taken as it is if it has the shape. */
function inlinePicture(key: string, value: unknown): CarriedPicture | ThemeProblem {
  const at = `assets.${key}`;
  if (
    !isRecord(value) ||
    typeof value.data !== 'string' ||
    typeof value.contentType !== 'string' ||
    typeof value.width !== 'number' ||
    typeof value.height !== 'number'
  ) {
    return {
      at,
      says: 'A picture in the file has `contentType`, `data` in base64, `width` and `height`.',
    };
  }

  if (!Object.values(PICTURE_TYPES).includes(value.contentType)) {
    return {
      at,
      says: `${printable(value.contentType, 40)} is not a picture type a theme carries.`,
    };
  }

  return {
    key,
    contentType: value.contentType,
    data: value.data,
    bytes: base64Bytes(value.data),
    width: value.width,
    height: value.height,
    ...(typeof value.alt === 'string' ? { alt: value.alt } : {}),
    from: 'theme.json',
  };
}

/** A picture in `assets/`, read and measured. */
async function folderPicture(
  directory: string,
  key: string,
  file: string,
): Promise<CarriedPicture | ThemeProblem> {
  const at = `assets/${file}`;
  const contentType = PICTURE_TYPES[extname(file).toLowerCase()]!;
  const bytes = new Uint8Array(await readFile(join(directory, file)));
  const size = measure(bytes);

  if (!size) {
    return {
      at,
      says:
        'Its width and height cannot be read from the file. Save it as PNG, JPEG, WebP or GIF, ' +
        'or carry it in theme.json under `assets` with its width and height.',
    };
  }

  return {
    key,
    contentType,
    data: Buffer.from(bytes).toString('base64'),
    bytes: bytes.byteLength,
    ...size,
    from: at,
  };
}

/**
 * Everything a release needs from a folder, read and checked with no network.
 *
 * `target` is the folder, or the theme file inside one.
 */
export async function readThemeFolder(target: string): Promise<ThemeFolder> {
  const isFile = extname(target).toLowerCase() === '.json';
  const directory = isFile ? dirname(target) : target;
  const path = isFile ? target : join(directory, 'theme.json');

  const raw = await readThemeFile(path);
  const report = validateTheme(raw);

  if (report.version === null || !isRecord(raw)) {
    throw new ThemeError(
      [...reportLines(report), `${path} is not a theme file this CLI can release.`].join('\n'),
    );
  }

  const problems: ThemeProblem[] = [];
  const warnings: ThemeProblem[] = [];

  // Tokens are not part of the listing gate, so a bad one is a warning: an
  // install drops it, one at a time, and keeps the rest.
  for (const problem of report.errors) {
    if (problem.at.startsWith('tokens')) warnings.push(problem);
  }

  // The pictures the layout names, from the file first and the folder second.
  const inline = isRecord(raw.assets) ? raw.assets : {};
  const assetsDirectory = join(directory, 'assets');
  const onDisk = (await filesIn(assetsDirectory)).filter(
    (file) => PICTURE_TYPES[extname(file).toLowerCase()] !== undefined,
  );

  const named = pictureKeys(raw.templates);
  const pictures: CarriedPicture[] = [];

  for (const key of named) {
    const stem = key.slice('asset:'.length);
    let found: CarriedPicture | ThemeProblem | undefined;

    if (key in inline) {
      found = inlinePicture(key, inline[key]);
    } else {
      const files = onDisk.filter((file) => basename(file, extname(file)) === stem);
      if (files.length > 1) {
        found = {
          at: `assets/${stem}`,
          says: `${files.join(' and ')} both answer to ${key}. Keep one.`,
        };
      } else if (files[0]) {
        found = await folderPicture(assetsDirectory, key, files[0]);
      }
    }

    // Not found is left to the listing gate below, which says it in the
    // platform's own words, at the band that names it.
    if (!found) continue;
    if ('says' in found) problems.push(found);
    else pictures.push(found);
  }

  for (const key of Object.keys(inline)) {
    if (!named.includes(key)) {
      warnings.push({
        at: `assets.${printable(key, 60)}`,
        says: 'No band names this picture, so it is not sent.',
      });
    }
  }

  for (const file of onDisk) {
    const key = `asset:${basename(file, extname(file))}`;
    if (!named.includes(key) && !(key in inline)) {
      warnings.push({ at: `assets/${file}`, says: `No band names ${key}, so it is not sent.` });
    }
  }

  if (pictures.length > MAX_PICTURES) {
    problems.push({
      at: 'assets',
      says: `A theme carries at most ${MAX_PICTURES} pictures and this one names ${pictures.length}.`,
    });
  }

  for (const picture of pictures) {
    if (picture.bytes > MAX_PICTURE_BYTES) {
      problems.push({
        at: picture.from === 'theme.json' ? `assets.${picture.key}` : picture.from,
        says: `${megabytes(picture.bytes)}, and a picture may be ${megabytes(MAX_PICTURE_BYTES)}. Make it smaller before it goes to every shop that installs this.`,
      });
    }
  }

  const total = pictures.reduce((sum, picture) => sum + picture.bytes, 0);
  if (total > MAX_PICTURE_TOTAL_BYTES) {
    problems.push({
      at: 'assets',
      says: `The pictures come to ${megabytes(total)}, and a theme may carry ${megabytes(MAX_PICTURE_TOTAL_BYTES)} in all.`,
    });
  }

  // The listing gate, exactly as the publish route runs it.
  const carried = new Set(pictures.map((picture) => picture.key));
  problems.push(
    ...strictTemplates(isRecord(raw.templates) ? raw.templates : {}, {
      thirdParty: true,
      resolvesPicture: (value) => carried.has(value),
    }),
  );
  problems.push(...copyShapeProblems(raw.copy));

  const { previews, left, previewProblems } = await readPreviews(join(directory, 'previews'));
  problems.push(...previewProblems);

  // The stylesheet, through the same check the platform runs when it is sent
  // and again at publish, against the contract of the design it is written over.
  const body = versionBody(raw);
  let stylesheet: ThemeFolder['stylesheet'] = null;
  const sheetPath = join(directory, 'theme.css');
  if (await exists(sheetPath)) {
    const source = await readFile(sheetPath, 'utf8');
    const design = sheetDesign(body.art);
    const checked = checkThemeSheet(source, {
      contract: designContract(design),
      file: 'theme.css',
    });
    problems.push(...checked.problems);
    warnings.push(...checked.warnings);
    stylesheet = { bytes: Buffer.byteLength(source), linkedBytes: checked.bytes, design };
    if (source.trim().length > 0) body.stylesheet = source;
  }

  return {
    path,
    body,
    pictures,
    previews,
    previewsLeft: left,
    stylesheet,
    problems,
    warnings,
  };
}

/** The design a theme file is written over: its `art.theme` when that is one of the platform's, else base. */
export function sheetDesign(art: Record<string, unknown>): string {
  return typeof art.theme === 'string' && designContract(art.theme) ? art.theme : 'base';
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

async function readPreviews(directory: string): Promise<{
  previews: PreviewPicture[];
  left: string[];
  previewProblems: ThemeProblem[];
}> {
  const files = (await filesIn(directory)).filter(
    (file) => PICTURE_TYPES[extname(file).toLowerCase()] !== undefined,
  );
  const previews: PreviewPicture[] = [];
  const previewProblems: ThemeProblem[] = [];

  for (const file of files.slice(0, MAX_PREVIEWS)) {
    const at = `previews/${file}`;
    const bytes = new Uint8Array(await readFile(join(directory, file)));

    if (bytes.byteLength > MAX_PREVIEW_BYTES) {
      previewProblems.push({
        at,
        says: `${megabytes(bytes.byteLength)}, and a screenshot may be ${megabytes(MAX_PREVIEW_BYTES)}.`,
      });
      continue;
    }

    // The server refuses a screenshot it cannot measure, because the card's
    // shape comes from it.
    if (!measure(bytes)) {
      previewProblems.push({
        at,
        says: 'Its size cannot be read from the file. Save it as PNG, JPEG or WebP.',
      });
      continue;
    }

    previews.push({
      file,
      contentType: PICTURE_TYPES[extname(file).toLowerCase()]!,
      data: Buffer.from(bytes).toString('base64'),
      bytes: bytes.byteLength,
    });
  }

  return { previews, left: files.slice(MAX_PREVIEWS), previewProblems };
}

/** The lines a folder's own problems and warnings print as, in `theme validate`'s layout. */
export function folderLines(folder: Pick<ThemeFolder, 'problems' | 'warnings'>): string[] {
  return [
    ...folder.problems.map((problem) => `  error    ${problem.at}: ${problem.says}`),
    ...folder.warnings.map((problem) => `  warning  ${problem.at}: ${problem.says}`),
  ];
}

// ---------------------------------------------------------------------------
// What a refusal says
// ---------------------------------------------------------------------------

const developerPage = (adminUrl: string) => `${adminUrl.replace(/\/$/, '')}/developer`;

/**
 * The refusals a developer settles on the Developer page in the admin, and
 * the sentence that sends them there.
 */
const DEVELOPER_REFUSALS = {
  developer_profile_required: 'Set up your developer profile on the Developer page in the admin:',
  developer_terms_required: 'Accept the Developer Terms on the Developer page in the admin:',
  developer_contact_unverified: 'Confirm your contact address on the Developer page in the admin:',
  theme_listing_suspended: 'The reason is on the Developer page in the admin, beside the listing:',
} as const;

type DeveloperRefusal = keyof typeof DEVELOPER_REFUSALS;

/**
 * Which of those a refusal is.
 *
 * By its type first. The server sends all four as a plain `conflict` today, so
 * a 409 is then recognised by what its message is about. Reading the message
 * is the weaker half and is kept to the one thing it decides, which is whether
 * to add a pointer; the message itself is always printed as the server wrote
 * it. When the server names these types, the first line is the whole answer.
 */
function developerRefusal(error: ApiError): DeveloperRefusal | null {
  if (error.type in DEVELOPER_REFUSALS) return error.type as DeveloperRefusal;
  if (error.status !== 409) return null;

  const message = error.message.toLowerCase();
  if (message.includes('developer profile')) return 'developer_profile_required';
  if (message.includes('developer terms')) return 'developer_terms_required';
  if (message.includes('contact address')) return 'developer_contact_unverified';
  if (message.includes('suspended')) return 'theme_listing_suspended';
  return null;
}

/**
 * A marketplace refusal, as lines a person can act on.
 *
 * Every problem on a refused publish is printed, in the order the server
 * found them, because the author is the one person who can fix them and needs
 * the addresses rather than the count the message carries. Server text is
 * tamed like a theme file's, since much of it quotes the file.
 */
export function explainApiError(error: ApiError, adminUrl: string): string[] {
  const lines = [printable(error.message, 400)];

  const problems = error.detail.problems ?? [];
  if (problems.length > 0) {
    lines.push('');
    for (const problem of problems) {
      lines.push(`  error    ${printable(problem.at, 120)}: ${printable(problem.says, 400)}`);
    }
  }

  for (const [field, messages] of Object.entries(error.detail.fields ?? {})) {
    lines.push(`  ${printable(field, 60)}: ${messages.map((m) => printable(m, 200)).join(' ')}`);
  }

  const refusal = developerRefusal(error);
  if (refusal) {
    lines.push(`${DEVELOPER_REFUSALS[refusal]} ${developerPage(adminUrl)}`);
  } else if (error.status === 404) {
    lines.push('`storeware theme listing show` lists your listings and their versions.');
  }

  return lines;
}

/** Runs a marketplace call, turning a refusal into the sentences above. */
async function explained<T>(credentials: Credentials, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ApiError) {
      throw new ThemeError(explainApiError(error, credentials.adminUrl).join('\n'));
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Releasing
// ---------------------------------------------------------------------------

/** The calls a release makes, swapped for stubs in tests. */
export interface ReleaseApi {
  draftThemeVersion: typeof draftThemeVersion;
  attachThemeAssets: typeof attachThemeAssets;
  addThemePreview: typeof addThemePreview;
  publishThemeVersion: typeof publishThemeVersion;
}

const LIVE: ReleaseApi = {
  draftThemeVersion,
  attachThemeAssets,
  addThemePreview,
  publishThemeVersion,
};

export interface Released {
  version: number;
  published: boolean;
  pictures: AttachedThemeAssets | null;
  previews: number;
}

/**
 * The pictures as the assets route reads them: a theme file whose `assets`
 * map is the only part that matters. Tokens and templates are empty because
 * the route reads the pictures and nothing else, and the design has already
 * gone to the versions route.
 */
export function assetsFile(pictures: readonly CarriedPicture[]): Record<string, unknown> {
  return {
    storeware: 'theme',
    version: KNOWN_THEME_FILE_VERSION,
    tokens: {},
    templates: {},
    assets: Object.fromEntries(
      pictures.map((picture) => [
        picture.key,
        {
          contentType: picture.contentType,
          data: picture.data,
          width: picture.width,
          height: picture.height,
          ...(picture.alt === undefined ? {} : { alt: picture.alt }),
        },
      ]),
    ),
  };
}

/**
 * Drafts the next version from a checked folder, sends its pictures and
 * screenshots, and publishes it unless asked to stop at the draft.
 *
 * A refused publish leaves the draft where it is. Its number is spent either
 * way, so the error says which version is waiting and that the next release
 * is a new one.
 */
export async function releaseTheme(
  credentials: Credentials,
  input: { slug: string; folder: ThemeFolder; note?: string; draft: boolean },
  options: { api?: ReleaseApi; onStep?: (line: string) => void } = {},
): Promise<Released> {
  const api = options.api ?? LIVE;
  const step = options.onStep ?? (() => undefined);
  const { slug, folder } = input;

  const drafted = await explained(credentials, () =>
    api.draftThemeVersion(credentials, slug, {
      ...folder.body,
      ...(input.note?.trim() ? { releaseNote: input.note.trim() } : {}),
    }),
  );
  const version = drafted.version;
  step(`Drafted version ${version} of ${slug}.`);

  let pictures: AttachedThemeAssets | null = null;
  if (folder.pictures.length > 0) {
    pictures = await explained(credentials, () =>
      api.attachThemeAssets(credentials, slug, version, assetsFile(folder.pictures)),
    );
    step(`Sent ${plural(pictures.carried, 'picture')}.`);
  }

  let previews = 0;
  for (const preview of folder.previews) {
    await explained(credentials, () =>
      api.addThemePreview(credentials, slug, version, {
        data: preview.data,
        contentType: preview.contentType,
      }),
    );
    previews += 1;
  }
  if (previews > 0) step(`Sent ${plural(previews, 'screenshot')}.`);

  if (input.draft) return { version, published: false, pictures, previews };

  try {
    await api.publishThemeVersion(credentials, slug, version);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw new ThemeError(
      [
        ...explainApiError(error, credentials.adminUrl),
        '',
        `Version ${version} stays a draft that no shop sees. Fix the file and release again, which makes version ${version + 1}.`,
      ].join('\n'),
    );
  }

  return { version, published: true, pictures, previews };
}

/** What a finished release says. */
export function releasedLines(slug: string, released: Released): string[] {
  const lines: string[] = [];

  if (released.pictures) {
    lines.push(`  pictures      ${released.pictures.carried} carried`);
    if (released.pictures.assetsDropped > 0) {
      lines.push(
        `  ${plural(released.pictures.assetsDropped, 'picture')} could not be read by the server, so the version does not carry them.`,
      );
    }
    for (const key of released.pictures.remeasured) {
      lines.push(`  ${key} was measured again from its bytes, and that size is kept.`);
    }
  }
  if (released.previews > 0) lines.push(`  screenshots   ${released.previews} added`);
  if (lines.length > 0) lines.push('');

  lines.push(
    released.published
      ? `  Published version ${released.version} of ${slug}. Shops can install it from the theme catalogue.`
      : `  Version ${released.version} of ${slug} is a draft that no shop sees. Publish it from the Developer page in the admin, or release again without --draft.`,
  );

  return lines;
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

function day(value: string | null): string {
  return value ? value.slice(0, 10) : '';
}

/** One listing in full, as `theme listing show <slug>` prints it. */
export function listingLines(listing: ThemeListing): string[] {
  const lines = [`  ${printable(listing.name)} (${listing.slug}), ${listing.status}`];

  if (listing.tagline) lines.push(`  tagline       ${printable(listing.tagline, 160)}`);
  if (listing.homepageUrl) lines.push(`  homepage      ${printable(listing.homepageUrl, 200)}`);
  if (listing.prices !== undefined)
    lines.push(`  price         ${priceLine(listing.prices)}, once per shop`);
  lines.push(`  author        ${printable(listing.authorName)}`);

  const counts = (['published', 'draft', 'withdrawn'] as const)
    .map((status) => [status, listing.versions.filter((v) => v.status === status).length] as const)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${count} ${status}`);
  lines.push(`  versions      ${counts.length > 0 ? counts.join(', ') : 'none yet'}`);

  if (listing.suspension) {
    lines.push(
      `  suspended     ${day(listing.suspension.at)}: ${printable(listing.suspension.reason, 300)}`,
    );
  }
  if (listing.moderation?.state === 'hidden') {
    lines.push(
      `  hidden        ${listing.moderation.reasons.map((reason) => printable(reason, 200)).join(' ')}`,
    );
  }

  return lines;
}

/** Every listing, one line each, as `theme listing show` prints them. */
export function listingsLines(listings: readonly ThemeListing[]): string[] {
  if (listings.length === 0) {
    return ['  No theme listings yet. `storeware theme listing create` makes one.'];
  }
  const width = Math.max(...listings.map((listing) => listing.slug.length));
  return listings.map(
    (listing) =>
      `  ${listing.slug.padEnd(width)}  ${listing.status.padEnd(9)}  ${plural(listing.versions.length, 'version')}  ${printable(listing.name)}`,
  );
}

/** A listing's versions, newest first. */
export function versionLines(listing: ThemeListing): string[] {
  if (listing.versions.length === 0) {
    return [`  ${listing.slug} has no versions yet. \`storeware theme release\` makes the first.`];
  }
  return [...listing.versions]
    .sort((a, b) => b.version - a.version)
    .map((version) =>
      [
        `  ${String(version.version).padStart(3)}`,
        version.status.padEnd(9),
        day(version.publishedAt ?? version.createdAt).padEnd(10),
        version.releaseNote ? printable(version.releaseNote, 80) : '',
      ]
        .join('  ')
        .trimEnd(),
    );
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

async function signedIn(): Promise<Credentials> {
  return requireCredentials(await loadConfig());
}

async function mine(credentials: Credentials, slug: string): Promise<ThemeListing> {
  const listings = await explained(credentials, () => listMyThemeListings(credentials));
  const found = listings.find((listing) => listing.slug === slug.trim().toLowerCase());
  if (found) return found;

  throw new ThemeError(
    listings.length === 0
      ? `You have no theme listing called ${slug}, or any yet. \`storeware theme listing create\` makes one.`
      : `You have no theme listing called ${slug}. Yours are: ${listings.map((l) => l.slug).join(', ')}.`,
  );
}

/** A flag's text, refusing a flag given with nothing after it. */
function text(args: Args, name: string): string | undefined {
  const value = args.flag(name);
  if (value === undefined && args.has(name)) {
    throw new ThemeError(`--${name} takes a value. Quote it if it has spaces.`);
  }
  return value;
}

async function listingCreate(args: Args): Promise<void> {
  const slug = text(args, 'slug');
  const name = text(args, 'name');
  if (!slug || !name) {
    throw new ThemeError(
      'A listing needs an address and a name:\n' +
        '  storeware theme listing create --slug harbour --name Harbour',
    );
  }

  const tagline = text(args, 'tagline');
  const description = text(args, 'description');
  const homepage = text(args, 'homepage');

  const credentials = await signedIn();
  const listing = await explained(credentials, () =>
    createThemeListing(credentials, {
      slug,
      name,
      ...(tagline ? { tagline } : {}),
      ...(description ? { description } : {}),
      ...(homepage ? { homepageUrl: homepage } : {}),
    }),
  );

  out('');
  for (const line of listingLines(listing)) out(line);
  out('');
  out('  No shop sees a listing until it has a published version.');
  out(`  storeware theme release <folder> --listing ${listing.slug}`);
  out('');
}

async function listingShow(args: Args): Promise<void> {
  const slug = args.positional(0);
  const credentials = await signedIn();

  if (slug) {
    const listing = await mine(credentials, slug);
    if (args.has('json')) {
      out(JSON.stringify(listing, null, 2));
      return;
    }
    out('');
    for (const line of listingLines(listing)) out(line);
    out('');
    for (const line of versionLines(listing)) out(line);
    out('');
    return;
  }

  const listings = await explained(credentials, () => listMyThemeListings(credentials));
  if (args.has('json')) {
    out(JSON.stringify(listings, null, 2));
    return;
  }
  out('');
  for (const line of listingsLines(listings)) out(line);
  out('');
}

/**
 * The edits the flags ask for. An empty value clears an optional field, which
 * is what the route reads null as; a name cannot be cleared.
 */
export function listingEdit(args: Args): ThemeListingEdit {
  const edit: ThemeListingEdit = {};

  const name = text(args, 'name');
  if (name !== undefined) {
    if (!name.trim()) throw new ThemeError('A theme needs a name, so --name cannot be empty.');
    edit.name = name;
  }

  const cleared = (value: string | undefined) =>
    value === undefined ? undefined : value.trim() === '' ? null : value;

  const tagline = cleared(text(args, 'tagline'));
  const description = cleared(text(args, 'description'));
  const homepage = cleared(text(args, 'homepage'));
  if (tagline !== undefined) edit.tagline = tagline;
  if (description !== undefined) edit.description = description;
  if (homepage !== undefined) edit.homepageUrl = homepage;

  const price = text(args, 'price');
  if (price !== undefined) edit.prices = pricesFrom(price);

  return edit;
}

const PRICE_CURRENCIES = ['usd', 'gbp', 'eur', 'inr'] as const;

/**
 * `--price usd=49,gbp=39,eur=45,inr=3999` in whole or decimal major units, or
 * `--price free`. All four, by hand: Storeware never converts a price.
 */
export function pricesFrom(value: string): ThemePrices | null {
  if (value.trim().toLowerCase() === 'free') return null;
  const found = new Map<string, number>();
  for (const part of value.split(',')) {
    const match = /^\s*([a-z]{3})\s*=\s*(\d+(?:\.\d{1,2})?)\s*$/i.exec(part);
    if (!match) {
      throw new ThemeError(
        `Read --price as currency=amount pairs, like usd=49,gbp=39,eur=45,inr=3999, or "free". "${part.trim()}" is not one.`,
      );
    }
    found.set(match[1]!.toLowerCase(), Math.round(Number(match[2]) * 100));
  }
  const missing = PRICE_CURRENCIES.filter((currency) => !found.has(currency));
  const extra = [...found.keys()].filter(
    (currency) => !(PRICE_CURRENCIES as readonly string[]).includes(currency),
  );
  if (missing.length > 0 || extra.length > 0) {
    throw new ThemeError(
      `--price sets all four of usd, gbp, eur and inr, by hand. ${
        missing.length > 0
          ? `Missing: ${missing.join(', ')}.`
          : `Not billed in: ${extra.join(', ')}.`
      }`,
    );
  }
  const prices = {
    usd: found.get('usd')!,
    gbp: found.get('gbp')!,
    eur: found.get('eur')!,
    inr: found.get('inr')!,
  };
  if (Object.values(prices).some((minor) => minor < 100 || minor > 10_000_000)) {
    throw new ThemeError('Each price is between 1.00 and 100000.00.');
  }
  return prices;
}

/** A price as `theme listing show` prints it. */
export function priceLine(prices: ThemePrices | null | undefined): string {
  if (!prices) return 'free';
  return PRICE_CURRENCIES.map(
    (currency) => `${currency} ${(prices[currency] / 100).toFixed(2)}`,
  ).join(', ');
}

async function listingEditCommand(args: Args): Promise<void> {
  const slug = args.positional(0);
  if (!slug)
    throw new ThemeError('Name the listing: storeware theme listing edit <slug> --name ...');

  const edit = listingEdit(args);
  if (Object.keys(edit).length === 0) {
    throw new ThemeError(
      'Nothing to change. Pass --name, --tagline, --description, --homepage or --price, and "" to clear a word.',
    );
  }

  const credentials = await signedIn();
  const listing = await explained(credentials, () => updateThemeListing(credentials, slug, edit));

  out('');
  for (const line of listingLines(listing)) out(line);
  out('');
}

/**
 * The checks a release runs, again every time a file in the folder is saved.
 *
 * Nothing is sent and nobody is signed in: this is the loop a developer keeps
 * open beside an editor while writing `theme.css`, so the sheet check's answer
 * (a refused `!important`, a selector reaching a platform part, a class the
 * design does not carry) arrives on save rather than at release.
 */
async function dev(args: Args): Promise<void> {
  const directory = resolve(process.cwd(), args.positional(0) ?? '.');

  const run = async (): Promise<void> => {
    try {
      const folder = await readThemeFolder(directory);
      out('');
      out(`  ${new Date().toLocaleTimeString()}  ${folder.path}`);
      for (const line of folderLines(folder)) out(line);
      if (folder.problems.length > 0) {
        out(`  ${plural(folder.problems.length, 'problem')} to fix before a release.`);
      } else if (folder.stylesheet) {
        out(
          `  Passes. theme.css over ${folder.stylesheet.design} is ${folder.stylesheet.linkedBytes} bytes as every shopper downloads it.`,
        );
      } else {
        out('  Passes.');
      }
    } catch (error) {
      out(`  ${(error as Error).message}`);
    }
  };

  await run();
  if (args.has('once')) return;

  out('  Watching for changes. Press Ctrl+C to stop.');
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(directory, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), 150);
  });
  await new Promise<never>(() => undefined);
}

async function release(args: Args): Promise<void> {
  const slug = text(args, 'listing');
  if (!slug) {
    throw new ThemeError(
      'Name the listing to release into: storeware theme release <folder> --listing <slug>\n' +
        '`storeware theme listing show` lists yours.',
    );
  }

  const note = text(args, 'note');
  if (note && note.trim().length > MAX_NOTE) {
    throw new ThemeError(`A release note is at most ${MAX_NOTE} characters.`);
  }

  // Read and checked before signing in, so a broken folder costs no round
  // trip and no version number.
  const folder = await readThemeFolder(resolve(process.cwd(), args.positional(0) ?? '.'));

  out('');
  const lines = folderLines(folder);
  for (const line of lines) out(line);
  if (lines.length > 0) out('');

  if (folder.stylesheet && folder.problems.length === 0) {
    out(
      `  theme.css over ${folder.stylesheet.design}: ${folder.stylesheet.linkedBytes} bytes as every shopper downloads it.`,
    );
    out('');
  }
  if (folder.previewsLeft.length > 0) {
    out(
      `  A listing shows ${MAX_PREVIEWS} screenshots, so ${folder.previewsLeft.join(', ')} ${folder.previewsLeft.length === 1 ? 'is' : 'are'} not sent.`,
    );
    out('');
  }

  if (folder.problems.length > 0) {
    throw new ThemeError(
      `${plural(folder.problems.length, 'problem')} in ${folder.path}, and the platform refuses a version with any. Nothing was sent.`,
    );
  }

  if (args.has('check')) {
    out(`  ${folder.path} passes the checks a release runs here. Nothing was sent.`);
    out('');
    return;
  }

  const credentials = await signedIn();
  const released = await releaseTheme(
    credentials,
    { slug, folder, ...(note ? { note } : {}), draft: args.has('draft') },
    { onStep: (line) => out(`  ${line}`) },
  );

  out('');
  for (const line of releasedLines(slug, released)) out(line);
  out('');
}

async function versions(args: Args): Promise<void> {
  const slug = args.positional(0);
  if (!slug) throw new ThemeError('Name the listing: storeware theme versions <slug>');

  const credentials = await signedIn();
  const listing = await mine(credentials, slug);
  if (args.has('json')) {
    out(JSON.stringify(listing.versions, null, 2));
    return;
  }

  out('');
  for (const line of versionLines(listing)) out(line);
  out('');
}

async function withdraw(args: Args): Promise<void> {
  const slug = args.positional(0);
  const given = args.positional(1);
  const version = Number(given);
  if (!slug || !given || !Number.isInteger(version) || version < 1) {
    throw new ThemeError(
      'Name the listing and the version: storeware theme withdraw <slug> <version>\n' +
        'A version is a whole number, as `storeware theme versions` lists it.',
    );
  }

  const credentials = await signedIn();
  await explained(credentials, () => withdrawThemeVersion(credentials, slug, version));

  out('');
  out(`  Version ${version} of ${slug} is out of the theme catalogue, for good.`);
  out('  Shops that installed it keep their copy.');
  out('');
}

/** Each marketplace command, by its id in `./commands`. */
export const THEME_MARKET_COMMANDS = {
  'theme.listing.create': listingCreate,
  'theme.listing.show': listingShow,
  'theme.listing.edit': listingEditCommand,
  'theme.release': release,
  'theme.dev': dev,
  'theme.versions': versions,
  'theme.withdraw': withdraw,
} satisfies Partial<Record<CommandId, (args: Args) => Promise<void>>>;
