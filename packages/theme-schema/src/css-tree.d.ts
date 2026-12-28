/**
 * The few parts of `css-tree` the sheet check uses, typed by hand: the package
 * ships no declarations. Each subpath is imported on its own so the bundle
 * never carries the syntax dictionary (`mdn-data`), which only the lexer reads.
 */

declare module 'css-tree/tokenizer' {
  export function tokenize(
    source: string,
    onToken: (type: number, start: number, end: number) => void,
  ): void;
  export const Ident: number;
  export const Function: number;
  export const AtKeyword: number;
  export const Hash: number;
  export const String: number;
  export const BadString: number;
  export const Url: number;
  export const BadUrl: number;
}

declare module 'css-tree/parser' {
  import type { CssNode, ParseOptions } from 'css-tree/ast';
  const parse: (source: string, options?: ParseOptions) => CssNode;
  export default parse;
}

declare module 'css-tree/generator' {
  import type { CssNode } from 'css-tree/ast';
  const generate: (node: CssNode) => string;
  export default generate;
}

declare module 'css-tree/walker' {
  import type { CssNode } from 'css-tree/ast';
  interface WalkContext {
    rule: CssNode | null;
    atrule: CssNode | null;
    declaration: CssNode | null;
  }
  const walk: ((
    ast: CssNode,
    options: { enter?: (this: WalkContext, node: CssNode) => void },
  ) => void) & { skip: symbol };
  export default walk;
}

/** Not a real subpath: the node shapes the walker hands over, as far as they are read. */
declare module 'css-tree/ast' {
  export interface Position {
    offset: number;
    line: number;
    column: number;
  }
  export interface CssLocation {
    start: Position;
    end: Position;
  }
  export interface CssNode {
    type: string;
    loc?: CssLocation | null;
    name?: string;
    property?: string;
    important?: boolean | string;
    prelude?: CssNode | null;
    block?: CssNode | null;
    children?: { toArray(): CssNode[] } | null;
    value?: unknown;
  }
  export interface ParseError {
    message: string;
    line?: number;
    column?: number;
  }
  export interface ParseOptions {
    positions?: boolean;
    parseCustomProperty?: boolean;
    onParseError?: (error: ParseError) => void;
  }
}
