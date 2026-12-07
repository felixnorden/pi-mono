/* oxlint-disable effecttsgo/global-date -- imports no Effect module, so the Effect-native form is unavailable */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChromePort } from "./port.ts";
import type { ActivityService } from "../activity.ts";
import type { RuntimeInfoService } from "../runtime-service.ts";
import type { TuiConfig } from "../config.ts";
import type { TuiSessionHost } from "../layers.ts";
import type { ModelMeta } from "../state.ts";
import type { UsageTotalsService } from "../usage-totals-service.ts";

/** The three services the port reads, resolved once in `main`'s prologue (D11). */
export interface TuiServiceHandles {
  readonly activity: ActivityService["Service"];
  readonly usage: UsageTotalsService["Service"];
  readonly runtime: RuntimeInfoService["Service"];
}

/** The pi-side inputs the service provider reads; state comes from the host. */
export interface ServiceChromeProviderSources {
  readonly config: () => TuiConfig;
  readonly model: () => ModelMeta;
  readonly extensionStatuses: () => ReadonlyMap<string, string>;
}

/** The one construction point: host + resolved handles, then a per-mount builder (D11). */
export function makeChromePortBuilder(
  host: TuiSessionHost,
  handles: TuiServiceHandles,
): (ctx: ExtensionContext, sources: ServiceChromeProviderSources) => ChromePort {
  return (ctx, sources) => makeServiceChromeProvider(ctx, host, handles, sources);
}

export function makeServiceChromeProvider(
  ctx: ExtensionContext,
  host: TuiSessionHost,
  handles: TuiServiceHandles,
  sources: ServiceChromeProviderSources,
): ChromePort {
  return {
    facts: {
      cwd: () => ctx.sessionManager.getCwd(),
      git: () => host.state.git,
      runtime: () => handles.runtime.current(),
      usage: () => handles.usage.totals(),
      model: () => sources.model(),
      contextUsage: () => ctx.getContextUsage(),
      extensionStatuses: () => sources.extensionStatuses(),
      activity: () => handles.activity.tracker(),
      lastDoneIn: () => host.state.lastDoneIn,
      config: () => sources.config(),
      theme: () => ctx.ui.theme,
      now: () => Date.now(),
      notifyWidth: () => process.stdout.columns ?? 80,
    },
  };
}
