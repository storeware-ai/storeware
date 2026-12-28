import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Which of a package's unit files may share one process, and which may not.
 *
 * Most of what a large unit suite costs is each file loading the same modules
 * again. A file that leaves nothing behind can run after another in one process
 * with those modules already loaded, so the packages that use this (core and
 * ai) run their unit files as two groups, in their `vitest.unit.config.ts`:
 *
 *   isolated   a fresh process for every file, which is what all of them had
 *   shared     one process for all of them, modules loaded once
 *
 * ISOLATED IS THE DEFAULT and shared has to be earned. A file is shared only
 * when reading it finds nothing that could outlive it: see `disturbance`. A
 * file that starts to mock something moves back by itself on the next run, and
 * a file this module cannot find is isolated, because the isolated group is
 * "every unit file except the shared ones" and not a list of its own.
 *
 * What reading cannot find is a file that changes a production module's own
 * state, by calling a setter it exports. Each package names those itself, in
 * `keptIsolated`.
 *
 * It lives here because this package is only ever a devDependency, so nothing
 * that ships can import it. `packages/core/src/test-groups.test.ts` tests the
 * rule, and turbo runs every package's tests again when a file here changes.
 */

/** What is particular to one package. It says this in its `src/test-groups.ts`. */
export interface UnitSuite {
  /** The package's own directory. */
  root: string;
  /** The folders in it that hold unit files. */
  folders: readonly string[];
  /**
   * Parts of a file name that mean another script runs it, such as
   * `.eval.test.`. `.integration.test.` is always one of them.
   */
  notUnit?: readonly string[];
  /** Files that read as harmless and are not, each with the reason. */
  keptIsolated: Readonly<Record<string, string>>;
}

/** `import { ... } from 'vitest'`, the one way of importing it this can follow. */
const NAMED_IMPORT = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]vitest['"]/g;

/**
 * What a test file does that the next file in the same process could feel, in
 * words, or null when there is nothing.
 *
 * Reads text and not syntax, comments included, so it can be wrong in one
 * direction: a file that only talks about `process.env` is isolated, which
 * costs a second. The rule for `vi` is a list of what is harmless rather than
 * of what is not, so a function vitest adds later is isolated until somebody
 * says otherwise.
 */
export function disturbance(source: string): string | null {
  let takesVi = false;
  let renames = false;
  const rest = source.replace(NAMED_IMPORT, (_whole, names: string) => {
    if (/\bvi\b/.test(names)) takesVi = true;
    if (/\bvi(?:test)?\s+as\b/.test(names)) renames = true;
    return '';
  });
  if (renames || /['"]vitest['"]/.test(rest)) {
    return 'imports vitest in a way that hides which of its functions are used';
  }
  // `vi.fn()` makes a function of the file's own and `vi.mocked` is a type.
  // Everything else on `vi` reaches modules, globals, the clock or the
  // environment, or puts one of them back.
  const used = /\bvi\s*\.\s*(?!(?:fn|mocked)\b)(\w+)/.exec(rest);
  if (used) return `uses vi.${used[1]}`;
  if (takesVi && /\bvi\b(?!\s*\.)/.test(rest)) return 'uses vi other than by calling it';
  if (/\bprocess\s*\??\.\s*env\b|\bimport\.meta\.env\b|['"](?:node:)?process['"]/.test(rest)) {
    return 'touches process.env';
  }
  if (
    /\b(?:globalThis|global|process)\s*(?:\.\s*\w+|\[[^\]]*\])+\s*(?:\?\?|\|\||&&)?=(?!=)/.test(
      rest,
    ) ||
    /\b(?:defineProperty|defineProperties|assign|set)\(\s*(?:globalThis|global|process)\b/.test(
      rest,
    ) ||
    /\bdelete\s+(?:globalThis|global|process)\b/.test(rest) ||
    /\bprocess\s*\.\s*(?:on|once|chdir|umask)\s*\(/.test(rest)
  ) {
    return 'changes a global';
  }
  // `Date.now = ...`, `console.warn = ...`, `Array.prototype.at = ...`, and a
  // static of a production class. By the capital letter and not by a list of
  // what is built in, so a class nobody thought of counts. A name and a dot are
  // needed, or `const rows: Row[] = []` would read as a change to `Row`.
  // `lastIndex` is where a regular expression has got to, set before each use.
  if (
    /\b(?:console|crypto|performance|[A-Z]\w*)\s*\.\s*(?!lastIndex\b)\w+(?:\s*\.\s*\w+|\[[^\]]*\])*\s*(?:\?\?|\|\||&&)?=(?![=>])/.test(
      rest,
    ) ||
    /\b(?:defineProperty|defineProperties|assign)\(\s*(?:console|crypto|performance|[A-Z]\w*)\b/.test(
      rest,
    ) ||
    /\bdelete\s+(?:console|crypto|performance|[A-Z]\w*)\s*\./.test(rest)
  ) {
    return 'changes something built in, or held by a class';
  }
  return null;
}

export interface TestGroups {
  /** Paths from the package root, `/` between the parts. */
  shared: string[];
  isolated: string[];
}

/** Every TypeScript file in the suite's folders, as a path from the package root. */
export function sourceFiles({ root, folders }: UnitSuite): string[] {
  return folders
    .flatMap((folder) =>
      readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
        .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')),
    )
    .sort();
}

/** The unit files: not the ones another script runs, and nothing outside the folders. */
export function isUnitFile({ folders, notUnit = [] }: UnitSuite, path: string): boolean {
  return (
    folders.some((folder) => path.startsWith(`${folder}/`)) &&
    path.endsWith('.test.ts') &&
    !['.integration.test.', ...notUnit].some((part) => path.includes(part)) &&
    !path.includes('/node_modules/')
  );
}

export function testGroups(suite: UnitSuite): TestGroups {
  const groups: TestGroups = { shared: [], isolated: [] };
  for (const path of sourceFiles(suite).filter((file) => isUnitFile(suite, file))) {
    const alone =
      Object.hasOwn(suite.keptIsolated, path) ||
      disturbance(readFileSync(join(suite.root, path), 'utf8'));
    groups[alone ? 'isolated' : 'shared'].push(path);
  }
  return groups;
}
