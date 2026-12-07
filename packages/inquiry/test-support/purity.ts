/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-record, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
/**
 * Architecture-law helpers shared by the core's tests (D15): the package keeps
 * non-test helpers under `test-support/`, beside `doubles.ts` and
 * `generators.ts`.
 */

/** The one pi specifier `src/core/` may import (the pi-free frame model). */
const ALLOWED = new Set(["@ftrdotdev/pi-tui/box-frame"]);

/** Specifiers the core must never import, outside the carve-out. */
const FORBIDDEN_IMPORT = [/^@earendil-works\//, /^@effect\/platform/, /^node:/];

/** Strip block and line comments so prose about `Layer` cannot fail the law. */
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Every specifier a module pulls in: static, re-exported, bare or dynamic. */
const SPECIFIER_PATTERNS = [
  /(?:import|export)[^;]*?from\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
] as const;

const specifiersOf = (text: string): readonly string[] =>
  SPECIFIER_PATTERNS.flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((match) => {
      const specifier = match[1];
      return specifier === undefined ? [] : [specifier];
    }),
  );

/**
 * Every `src/core/` violation in the given sources: a forbidden import outside
 * the box-frame carve-out, or a `Layer` construction.
 */
export const findViolations = (sources: Record<string, string>): readonly string[] =>
  Object.entries(sources).flatMap(([file, source]) => {
    const text = code(source);
    const imports = [...new Set(specifiersOf(text))]
      .filter(
        (specifier) => !ALLOWED.has(specifier) && FORBIDDEN_IMPORT.some((re) => re.test(specifier)),
      )
      .map((specifier) => `${file}: forbidden import ${specifier}`);
    const layers = /\bLayer\./.test(text) ? [`${file}: builds a Layer in the core`] : [];
    return [...imports, ...layers];
  });
