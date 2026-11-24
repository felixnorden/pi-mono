import type { Theme } from "@earendil-works/pi-coding-agent";

/** The theme members the workspace's subjects read. */
export type ThemeMembers = Pick<Theme, "fg" | "bg" | "bold" | "strikethrough" | "style">;

/**
 * A theme that styles nothing: every member returns its text unchanged, so
 * render output is plain text an assertion can search. Only the members the
 * workspace's subjects read are present; a member a subject does not read is
 * deliberately absent so a new dependency shows up as a type error.
 */
export const passthroughTheme: ThemeMembers = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
  strikethrough: (text) => text,
  style: (text) => text,
};

/**
 * A theme value for a subject whose parameter is the full `Theme`.
 *
 * `Theme` is a class with private fields, so no object literal is structurally
 * assignable to it: this function holds the one cast in the workspace. The
 * overrides state the members a subject reads beyond the passthrough set — a
 * marker theme that paints the selection, or a stub with counted calls.
 */
export const themeDouble = (overrides: Partial<Theme> = {}): Theme =>
  ({ ...passthroughTheme, ...overrides }) as Theme;
