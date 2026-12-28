// css-tree ships no types; these ambient ones must reach every package compiling this from source.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./css-tree.d.ts" />
import type { CssNode, ParseError } from 'css-tree/ast';
import generate from 'css-tree/generator';
import parse from 'css-tree/parser';
import * as token from 'css-tree/tokenizer';
import walk from 'css-tree/walker';
import { DESIGN_CONTRACTS } from './contract.generated';
import type { ThemeProblem } from './strict';

/**
 * A theme developer's own stylesheet, checked and cleaned.
 *
 * A sold theme is data plus a stylesheet over one of the platform's designs.
 * Nothing in it runs, and there is no person reviewing it, so this file is the
 * whole gate between a stranger's CSS and every shop that installs it. The
 * same function runs in the CLI before upload and in the API at publish, so an
 * author is told exactly what the platform will say.
 *
 * What it guarantees, and how:
 *
 * - **Nothing is fetched.** No `url()`, no `@import`, no `@font-face`, no
 *   `image-set()` or `src()`, read from the TOKENS rather than the tree, so a
 *   custom property's raw value is held to it too. Faces come from the
 *   platform's own families (`var(--sw-face-*)`), which is also why a sheet
 *   cannot track who looks at a shop.
 * - **It never outranks the platform.** The cleaned sheet is wholly inside
 *   `@layer theme`, which loses to every unlayered platform rule, and
 *   `!important` is refused because an important declaration in a layer beats
 *   the platform's unlayered ones: the one way out of the layer.
 * - **The platform's own parts stay visible.** Selectors that name them are
 *   refused. Nothing that holds one can be hidden, shrunk to nothing, faded out
 *   or made to ignore the pointer: not the page root, which holds the consent
 *   banner and the trade bands, and not the elements the design's contract
 *   lists around the report link, the currency and language choices and the
 *   basket link.
 * - **It is small.** A cap on what was sent and a smaller one on what is
 *   linked, which is the cleaned sheet.
 *
 * What it does not do: judge taste, or promise a selector matches anything.
 * A class the design does not carry is a warning, not a refusal, because the
 * worst it does is nothing.
 */

/** The most a sheet may be as sent, comments and all. */
export const SHEET_SOURCE_LIMIT = 200_000;

/** The most the cleaned sheet may be, in bytes, as every shopper downloads it. */
export const SHEET_LIMIT = 40_000;

/** The layer every developer sheet lives in. The platform's own designs use it too. */
export const SHEET_LAYER = 'theme';

/**
 * The at-rules a sheet may use. Everything else is refused by name, because
 * each one left out does something a sheet must not: `@import` and
 * `@font-face` fetch, `@property` re-types the platform's own custom
 * properties for the whole page, `@namespace` and `@charset` change how the
 * rest is read, `@page` reaches the printed receipt.
 */
const ALLOWED_AT_RULES: ReadonlySet<string> = new Set([
  'media',
  'supports',
  'container',
  'keyframes',
  'layer',
  'scope',
  'starting-style',
]);

const WHY_NOT_AT: Readonly<Record<string, string>> = {
  import: 'A sheet cannot load another sheet. Put the rules in this one.',
  'font-face':
    'A sheet cannot bring its own typefaces. Use the platform’s families through var(--sw-face-display) and the other --sw-face-* properties.',
  property:
    '@property re-types a custom property for the whole page, the platform’s own included, so a sheet cannot register one.',
  namespace: 'A sheet cannot change how selectors are read.',
  charset: 'Sheets are always UTF-8; leave @charset out.',
  page: 'A sheet styles the shop, not what a shopper prints.',
};

/**
 * Functions that fetch something. `url()` is usually a url-token rather than a
 * function, and both are refused; the rest take a string that is a URL.
 */
const FETCHING_FUNCTIONS: ReadonlySet<string> = new Set([
  'url',
  'src',
  'image-set',
  '-webkit-image-set',
  'element',
  '-moz-element',
  'paint',
  'expression',
]);

/** Properties that were ways to run code in old browsers. */
const REFUSED_PROPERTIES: ReadonlySet<string> = new Set(['behavior', '-moz-binding']);

/**
 * What a rule on the page root may not set: the properties that hide, shrink,
 * blank or disarm everything under it, platform parts included.
 */
const ROOT_HIDING: ReadonlySet<string> = new Set([
  'display',
  'visibility',
  'opacity',
  'content-visibility',
  'clip',
  'clip-path',
  'mask',
  'mask-image',
  '-webkit-mask',
  '-webkit-mask-image',
  'filter',
  'transform',
  'scale',
  'translate',
  'rotate',
  'zoom',
  'pointer-events',
  // A keyframe can set any of the above, so the root runs none.
  'animation',
  'animation-name',
]);

/**
 * The platform's own parts, which a sheet may not name at all: the consent
 * banner, the trade, demo and practice bands, the report link, and the
 * currency and language choices. Each is drawn by the platform on every design
 * with these classes (the designs' footers reuse them), so the list holds for
 * whichever design a sheet is written over.
 *
 * Elements that merely hold one (the footer around the report link) are in
 * each design's contract as containers instead, where a sheet may style them
 * but not hide them.
 */
export const PROTECTED_CLASSES: readonly string[] = [
  'sw-consent',
  'sw-trade-band',
  'sw-report',
  'sw-currency',
  'sw-locale',
];

/** Reserved for platform parts added later, so a sheet cannot name one before it exists. */
export const PLATFORM_ATTRIBUTE = 'data-sw-platform';

/**
 * What a design's markup promises a sheet: the classes it carries, and which
 * of them sit on an element holding one of the platform's own parts (the
 * footer around the report link, say). Generated from the designs themselves;
 * see `./contract.generated.ts`.
 */
export interface DesignContract {
  /** Every class the design's pages carry. */
  classes: readonly string[];
  /** Classes on an element with a platform part inside it. */
  containers: readonly string[];
  /** Tag names of the same elements. */
  containerTags: readonly string[];
  /** Classes the design used to carry, with the day each left. */
  retired: Readonly<Record<string, string>>;
}

export interface SheetOptions {
  /**
   * The contract of the design the sheet is written over. Without one, only
   * the page root is protected and no class is warned about.
   */
  contract?: DesignContract | undefined;
  /** What a problem's address starts with. */
  file?: string | undefined;
}

export interface SheetResult {
  /** The cleaned sheet, wholly inside `@layer theme`, or null when refused. */
  css: string | null;
  /** Each reason the sheet is refused. Empty means it may be published. */
  problems: ThemeProblem[];
  /** What is allowed but probably not meant. */
  warnings: ThemeProblem[];
  /** The cleaned sheet's size in bytes, or 0 when refused. */
  bytes: number;
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/** Line and column of an offset, one-based, as an editor counts them. */
function locator(source: string): (offset: number) => { line: number; column: number } {
  const starts: number[] = [0];
  for (let at = 0; at < source.length; at += 1) {
    if (source.charCodeAt(at) === 10) starts.push(at + 1);
  }
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return { line: low + 1, column: offset - starts[low]! + 1 };
  };
}

const childrenOf = (node: CssNode | null | undefined): CssNode[] =>
  node?.children ? node.children.toArray() : [];

/**
 * Whether the last compound of a selector could match an element holding a
 * platform part: the page root (`html`, `body`, `:root`, `*`, or a compound
 * naming no element, class or id, since an attribute alone matches the root,
 * which carries `data-sw-*`), or an element the design's contract lists as a
 * container. A pseudo-element is a box of its own. `&` stands for the rule it
 * is nested in.
 */
function couldHoldAPart(
  selector: CssNode,
  parentCould: boolean,
  containers: ReadonlySet<string>,
  containerTags: ReadonlySet<string>,
): boolean {
  const parts = childrenOf(selector);
  let start = 0;
  parts.forEach((part, index) => {
    if (part.type === 'Combinator') start = index + 1;
  });
  const compound = parts.slice(start);

  if (compound.some((part) => part.type === 'PseudoElementSelector')) return false;
  if (compound.some((part) => part.type === 'Percentage')) return false;

  const classes = compound.filter((part) => part.type === 'ClassSelector');
  if (classes.some((part) => containers.has(String(part.name)))) return true;

  let open = classes.length === 0 && !compound.some((part) => part.type === 'IdSelector');
  for (const part of compound) {
    if (part.type !== 'TypeSelector') continue;
    const name = String(part.name).toLowerCase();
    if (containerTags.has(name)) return true;
    if (name !== 'html' && name !== 'body' && name !== '*') open = false;
  }
  if (compound.some((part) => part.type === 'NestingSelector')) return open && parentCould;
  return open;
}

/**
 * Whether a declaration on an element holding a platform part would hide it.
 * `display`, `visibility` and `opacity` are read by value, so a page root can
 * still be a flex container; the rest hide, shrink or disarm whatever their
 * value, and are refused there outright. A custom property in one of the three
 * could be anything, so it is refused too.
 */
function hides(property: string, value: string): boolean {
  if (!ROOT_HIDING.has(property)) return false;
  const text = value.trim().toLowerCase();
  if (property === 'display' || property === 'visibility' || property === 'opacity') {
    if (text.includes('var(') || text.includes('env(') || text.includes('attr(')) return true;
  }
  if (property === 'display') return /\bnone\b/.test(text);
  if (property === 'visibility') return text !== 'visible';
  if (property === 'opacity') {
    const match = /^(-?[\d.]+)(%?)$/.exec(text);
    if (!match) return true;
    const amount = Number(match[1]) / (match[2] === '%' ? 100 : 1);
    return !(amount >= 0.5);
  }
  return true;
}

/** Every class a selector names, nested `:is()` and `:not()` lists included. */
function classesIn(node: CssNode, into: Set<string>): Set<string> {
  if (node.type === 'ClassSelector' && typeof node.name === 'string') into.add(node.name);
  for (const child of childrenOf(node)) classesIn(child, into);
  return into;
}

/**
 * Check and clean a theme's stylesheet.
 *
 * Returns the cleaned sheet only when there is nothing to refuse; a sheet with
 * one problem is not linked in part, because the part that survived is not the
 * sheet the author tested.
 */
export function checkThemeSheet(source: string, options: SheetOptions = {}): SheetResult {
  const file = options.file ?? 'theme.css';
  const problems: ThemeProblem[] = [];
  const warnings: ThemeProblem[] = [];
  const refused = (): SheetResult => ({ css: null, problems, warnings, bytes: 0 });

  const sent = byteLength(source);
  if (sent > SHEET_SOURCE_LIMIT) {
    problems.push({
      at: file,
      says: `The sheet is ${sent} bytes and the most one may be is ${SHEET_SOURCE_LIMIT}.`,
    });
    return refused();
  }

  const where = locator(source);
  const address = (offset: number): string => {
    const { line, column } = where(offset);
    return `${file}:${line}:${column}`;
  };

  // The tokens first: what fetches, and what hides behind an escape, is the
  // same wherever it sits, a custom property's raw value included.
  token.tokenize(source, (type, start, end) => {
    const text = source.slice(start, end);
    if (type === token.Url || type === token.BadUrl) {
      problems.push({
        at: address(start),
        says: 'A sheet cannot load anything from an address. Pictures belong in a band’s picture setting; typefaces are the platform’s own.',
      });
      return;
    }
    if (type === token.Function) {
      const name = text.slice(0, -1).toLowerCase();
      if (FETCHING_FUNCTIONS.has(name)) {
        problems.push({
          at: address(start),
          says: `${name}() loads something from an address, which a sheet cannot do.`,
        });
      }
    }
    if (
      (type === token.Ident ||
        type === token.Function ||
        type === token.AtKeyword ||
        type === token.Hash) &&
      text.includes('\\')
    ) {
      problems.push({
        at: address(start),
        says: 'Escapes are only allowed inside quoted strings, so a name always reads as what it is.',
      });
    }
  });

  let ast: CssNode;
  try {
    ast = parse(source, {
      positions: true,
      parseCustomProperty: false,
      onParseError: (error: ParseError) => {
        problems.push({
          at: error.line ? `${file}:${error.line}:${error.column ?? 1}` : file,
          says: `This is not CSS a browser would read the same way: ${error.message}`,
        });
      },
    });
  } catch (error) {
    problems.push({ at: file, says: `The sheet could not be read: ${(error as Error).message}` });
    return refused();
  }

  const at = (node: CssNode): string =>
    node.loc ? `${file}:${node.loc.start.line}:${node.loc.start.column}` : file;

  walk(ast, {
    enter(node) {
      if (node.type === 'Atrule') {
        const name = String(node.name).toLowerCase();
        if (!ALLOWED_AT_RULES.has(name)) {
          problems.push({
            at: at(node),
            says: WHY_NOT_AT[name] ?? `@${name} is not one of the at-rules a sheet may use.`,
          });
        }
        return;
      }

      if (node.type === 'Declaration') {
        const property = String(node.property).toLowerCase();
        if (node.important) {
          problems.push({
            at: at(node),
            says: `!important on ${property} would outrank the platform’s own rules. Leave it out: inside the theme layer, a later or more specific rule wins without it.`,
          });
        }
        if (REFUSED_PROPERTIES.has(property)) {
          problems.push({ at: at(node), says: `${property} is not a property a sheet may set.` });
        }
        return;
      }

      if (node.type === 'Rule' && node.prelude?.type === 'SelectorList') {
        const text = generate(node.prelude);

        const named = classesIn(node.prelude, new Set());
        if (
          text.toLowerCase().includes(PLATFORM_ATTRIBUTE) ||
          PROTECTED_CLASSES.some((name) => named.has(name))
        ) {
          problems.push({
            at: at(node),
            says: `"${text}" reaches a part of the page the platform draws (the consent banner, the report link, the currency and language choices, the trade bands). A sheet cannot style those.`,
          });
        }

        if (options.contract) {
          const known = new Set(options.contract.classes);
          const retired = [...named].filter((name) => options.contract!.retired[name]);
          const unknown = [...named].filter((name) => !known.has(name) && !retired.includes(name));
          if (retired.length > 0) {
            warnings.push({
              at: at(node),
              says: `The design stopped carrying ${retired.map((name) => `.${name} (${options.contract!.retired[name]})`).join(', ')}, so this rule matches nothing now.`,
            });
          }
          if (unknown.length > 0) {
            warnings.push({
              at: at(node),
              says: `${unknown.map((name) => `.${name}`).join(', ')} is not in the design’s markup contract, so it may match nothing, or stop matching without notice.`,
            });
          }
        }
      }
    },
  });

  /*
   * The page root and the design's containers, read with nesting: a rule
   * decides whether its own declarations, and any rule nested in it through
   * `&`, could land on an element holding a platform part. Keyframe steps are not selectors and are skipped, which is why an
   * animation on the root is refused instead.
   */
  const containers = new Set(options.contract?.containers ?? []);
  const containerTags = new Set(options.contract?.containerTags ?? []);
  const visit = (nodes: CssNode[], rootish: boolean): void => {
    for (const node of nodes) {
      if (node.type === 'Atrule') {
        if (String(node.name).toLowerCase() === 'keyframes') continue;
        visit(childrenOf(node.block), rootish);
        continue;
      }
      if (node.type === 'Rule' && node.prelude?.type === 'SelectorList') {
        const could = childrenOf(node.prelude).some((selector) =>
          couldHoldAPart(selector, rootish, containers, containerTags),
        );
        visit(childrenOf(node.block), could);
        continue;
      }
      if (node.type === 'Declaration' && rootish) {
        const property = String(node.property).toLowerCase();
        const value = node.value ? generate(node.value as CssNode) : '';
        if (hides(property, value)) {
          problems.push({
            at: at(node),
            says: `This rule can match the page itself or an element holding the platform’s own parts (the consent banner, the report link, the currency and language choices), and ${property}: ${value} there could hide them. Set it on the element you mean instead.`,
          });
        }
      }
    }
  };
  visit(childrenOf(ast), false);

  if (problems.length > 0) return refused();

  const css = `@layer ${SHEET_LAYER}{${generate(ast)}}`;
  const bytes = byteLength(css);
  if (bytes > SHEET_LIMIT) {
    problems.push({
      at: file,
      says: `Cleaned, the sheet is ${bytes} bytes and the most a shop links is ${SHEET_LIMIT}. Every shopper downloads it on every page.`,
    });
    return refused();
  }

  return { css, problems, warnings, bytes };
}

/**
 * The markup contract of one of the platform's designs (`base`, `force`, ...),
 * or undefined for a key that is not one.
 */
export function designContract(design: string): DesignContract | undefined {
  return Object.hasOwn(DESIGN_CONTRACTS, design) ? DESIGN_CONTRACTS[design] : undefined;
}
