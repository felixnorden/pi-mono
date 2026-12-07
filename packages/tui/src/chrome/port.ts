/* oxlint-disable effecttsgo/global-date -- imports no Effect module, so the Effect-native form is unavailable */
// The chrome input port (types only in Slice 1).
//
// Every member is a live getter: the pi render seam is synchronous, so a
// snapshot or a promise cannot satisfy it. Slices 3-6 write each planner once
// against `ChromePort`; Slice 9 adds the plain provider and its test.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TuiConfig } from "../config.ts";
import type { FooterState, ModelMeta, UsageTotals } from "../state.ts";
import type { GitStatus } from "../commands/git-status.ts";
import type { RuntimeInfo } from "../runtime.ts";
import { getUsageTotals } from "../state.ts";

export interface ChromeFacts {
  readonly cwd: () => string;
  readonly git: () => GitStatus;
  readonly runtime: () => readonly RuntimeInfo[];
  readonly usage: () => UsageTotals;
  readonly model: () => ModelMeta;
  readonly contextUsage: () => ReturnType<ExtensionContext["getContextUsage"]>;
  readonly extensionStatuses: () => ReadonlyMap<string, string>;
  readonly activity: () => FooterState["tracker"];
  readonly lastDoneIn: () => number | undefined;
  readonly config: () => TuiConfig;
  readonly theme: () => Theme;
  readonly now: () => number;
  readonly notifyWidth: () => number;
}

export interface ChromePort {
  readonly facts: ChromeFacts;
}

/** The pi-side inputs the plain provider reads (Slice 9). */
export interface ChromeProviderSources {
  readonly state: () => FooterState;
  readonly config: () => TuiConfig;
  readonly model: () => ModelMeta;
  readonly extensionStatuses: () => ReadonlyMap<string, string>;
}

/**
 * The plain provider (legacy, D13): plan 1's mount used it. It stays as the
 * parity oracle for `makeServiceChromeProvider` and is deleted when the plain
 * path is retired, together with `getUsageTotals`.
 */
export function makePlainChromeProvider(
  ctx: ExtensionContext,
  sources: ChromeProviderSources,
): ChromePort {
  return {
    facts: {
      cwd: () => ctx.sessionManager.getCwd(),
      git: () => sources.state().git,
      runtime: () => sources.state().runtime,
      usage: () => getUsageTotals(ctx),
      model: () => sources.model(),
      contextUsage: () => ctx.getContextUsage(),
      extensionStatuses: () => sources.extensionStatuses(),
      activity: () => sources.state().tracker,
      lastDoneIn: () => sources.state().lastDoneIn,
      config: () => sources.config(),
      theme: () => ctx.ui.theme,
      now: () => Date.now(),
      notifyWidth: () => process.stdout.columns ?? 80,
    },
  };
}
