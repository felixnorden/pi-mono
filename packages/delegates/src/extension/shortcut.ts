/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Array as EffectArray, Option, Predicate, Schema, String as EffectString } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_INSPECT_SHORTCUT } from "../presentation/shortcut.ts";

/** A per-user override; the CLI environment is the least surprising place for a one-off run. */
export const INSPECT_SHORTCUT_ENV = "PI_DELEGATES_INSPECTOR_SHORTCUT";

/** The extension's own settings file; Pi's `keybindings.json` only names built-in actions. */
export const INSPECT_SHORTCUT_FILE = "delegates.json";

const SYMBOLS = [
  "`",
  "-",
  "=",
  "[",
  "]",
  "\\",
  ";",
  "'",
  ",",
  ".",
  "/",
  "!",
  "@",
  "#",
  "$",
  "%",
  "^",
  "&",
  "*",
  "(",
  ")",
  "_",
  "+",
  "|",
  "~",
  "{",
  "}",
  ":",
  "<",
  ">",
  "?",
];

const NAMED_KEYS = new Set([
  // ASCII ranges only: splitting into code units is exact here.
  ...EffectString.split("abcdefghijklmnopqrstuvwxyz", ""),
  ...EffectString.split("0123456789", ""),
  ...SYMBOLS,
  "escape",
  "esc",
  "enter",
  "return",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "clear",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
]);

const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);

/** `ctrl+space`, `ctrl+alt+i`, `f2`, or any key Pi's `KeyId` accepts. */
export const isValidInspectShortcut = (value: string): boolean => {
  const parts = EffectString.split(EffectString.toLowerCase(EffectString.trim(value)), "+");
  const key = parts.pop();
  if (key === undefined || key.length === 0) return false;
  if (new Set(parts).size !== parts.length) return false;
  if (EffectArray.some(parts, (modifier) => !MODIFIERS.has(modifier))) return false;
  return NAMED_KEYS.has(key) || /^f(?:[1-9]|1[0-2])$/.test(key);
};

const accepted = (value: unknown): string | undefined =>
  typeof value === "string" && isValidInspectShortcut(value) ? EffectString.trim(value) : undefined;

const fromFile = (agentDir: string): string | undefined => {
  try {
    const parsed: unknown = Option.getOrUndefined(
      Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(
        readFileSync(join(agentDir, INSPECT_SHORTCUT_FILE), "utf8"),
      ),
    );
    if (!Predicate.isObject(parsed)) return undefined;
    return accepted(parsed.inspectorShortcut);
  } catch {
    return undefined;
  }
};

/** Option beats environment, environment beats the user file, then the default. */
export const resolveInspectShortcut = (
  configured: string | undefined,
  agentDir: string = getAgentDir(),
): string =>
  accepted(configured) ??
  // This pure resolver's documented fallback is the variable, and its tests
  // stub `process.env`; no Effect runtime is in scope to read a `Config` from.
  // oxlint-disable-next-line effecttsgo/process-env -- the env var is this resolver's documented fallback
  accepted(process.env[INSPECT_SHORTCUT_ENV]) ??
  fromFile(agentDir) ??
  DEFAULT_INSPECT_SHORTCUT;
