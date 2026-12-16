/* oxlint-disable effecttsgo/async-function, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-number, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Input,
  Key,
  matchesKey,
  SelectList,
  type SelectItem,
  type TUI,
  Text,
} from "@earendil-works/pi-tui";
import { makeBorderedBox } from "../components/bordered-box.ts";
import {
  adjustSmartCompactionProbability,
  adjustMaxCandidates,
  adjustContextTokens,
  SMART_COMPACTION_PROBABILITY_STEP,
  MAX_CANDIDATES_STEP,
  CONTEXT_TOKENS_STEP,
  MIN_CONTEXT_TOKENS_MIN,
  MIN_CONTEXT_TOKENS_MAX,
  NUDGE_CONTEXT_TOKENS_MIN,
  NUDGE_CONTEXT_TOKENS_MAX,
  type IconMode,
  type TuiConfig,
  type SettingsLanguage,
} from "../config.ts";
import { VimRouter } from "../vim/vim-router.ts";
import { factsFor, flagOf } from "../chrome/facts.ts";

interface SettingItem {
  id: string;
  label: string;
  currentValue: string;
}

type Tab = "features" | "compaction" | "icons" | "segments" | "telemetry";

const BASE_TABS: readonly Tab[] = ["features", "icons", "segments", "telemetry"];
const COMPACTION_TAB: Tab = "compaction";

/**
 * The tab order. The Compaction tab exists only while the tracker extension is
 * loaded, so a session without it never shows tracker-only settings.
 */
const tabsFor = (hasTracker: boolean): readonly Tab[] =>
  hasTracker ? ["features", COMPACTION_TAB, "icons", "segments", "telemetry"] : BASE_TABS;

const COPY = {
  en: {
    title: "TUI Settings",
    tabs: {
      features: "General",
      compaction: "Compaction",
      icons: "Icons",
      segments: "Footer",
      telemetry: "Telemetry",
    },
    hint: "Tab/Shift+Tab/←/→/h/l: tabs · ↑/↓/j/k: move · Enter/Space: change · +/−: step value · Esc/q: close",
    editHint: "Type a value · Enter: save · Esc: cancel",
    invalidNumberHint: "Not a number · Enter: save · Esc: cancel",
    labels: {
      enabled: "Enabled",
      vim: "Vim mode",
      language: "Language",
      iconMode: "Icon mode",
      smartCompactionEnabled: "Smart compaction",
      smartCompactionClassifier: "Compaction classifier",
      smartCompactionNeedsContextProbability: "Needs-context probability",
      smartCompactionMinAnswerConfidence: "Minimum answer confidence",
      smartCompactionMinContextTokens: "Compaction minimum (tokens)",
      smartCompactionMinContextFraction: "Compaction minimum (window fraction)",
      smartCompactionNudgeContextTokens: "Context warning (tokens)",
      smartCompactionNudgeContextFraction: "Context warning (window fraction)",
      smartCompactionMaxCandidates: "Max items judged",
    },
    values: {
      on: "On",
      off: "Off",
      languages: { en: "English" },
      icons: { auto: "Auto", nerd: "Nerd", ascii: "ASCII" },
    },
  },
} as const;

type SettingsCopy = (typeof COPY)[SettingsLanguage];

function toggleSetting(config: TuiConfig, key: keyof TuiConfig["footerSegments"]): TuiConfig {
  return {
    ...config,
    footerSegments: {
      ...config.footerSegments,
      [key]: !config.footerSegments[key],
    },
  };
}

function cycleIconMode(config: TuiConfig): TuiConfig {
  const order: IconMode[] = ["auto", "nerd", "ascii"];
  const currentIdx = order.indexOf(config.icons.mode);
  const next = order[(currentIdx + 1) % order.length] ?? order[0] ?? config.icons.mode;
  return { ...config, icons: { mode: next } };
}

function toggleEnabled(config: TuiConfig): TuiConfig {
  return { ...config, enabled: !config.enabled };
}

function toggleVim(config: TuiConfig): TuiConfig {
  return { ...config, vim: !config.vim };
}

function toggleLanguage(config: TuiConfig): TuiConfig {
  return { ...config, settingsLanguage: config.settingsLanguage };
}

function toggleTelemetry(config: TuiConfig, key: keyof TuiConfig["telemetry"]): TuiConfig {
  return {
    ...config,
    telemetry: { ...config.telemetry, [key]: !config.telemetry[key] },
  };
}

/** A classifier the picker can offer. Structural, so a registry model fits. */
export interface ClassifierDescriptor {
  readonly provider: string;
  readonly id: string;
  readonly name?: string | undefined;
}

/** The classifier fields this dialog needs from the model registry. Structural,
 *  so `ctx.modelRegistry` satisfies it and tests pass a plain object. */
export interface ClassifierSource {
  readonly getAvailableOfType: (type: "classifier") => Promise<readonly ClassifierDescriptor[]>;
  readonly getModelsOfType: (type: "classifier") => readonly ClassifierDescriptor[];
}

/** The slice of `ExtensionAPI` the dialog needs to detect the tracker. */
export interface TrackerProbe {
  readonly getAllTools: () => readonly { readonly name: string }[];
  readonly getCommands: () => readonly { readonly name: string; readonly source: string }[];
}

/**
 * Whether the tracker extension is loaded in this session. The tracker
 * registers a tool and a command named `tracker`; either one proves presence,
 * so the Compaction tab is hidden when it is not installed.
 */
export const hasTrackerExtension = (probe: TrackerProbe): boolean =>
  probe.getAllTools().some((tool) => tool.name === "tracker") ||
  probe
    .getCommands()
    .some((command) => command.name === "tracker" && command.source === "extension");

export interface ClassifierChoice {
  /** `"provider/modelId"`, or null for the preference order. */
  readonly value: string | null;
  readonly label: string;
}

const AUTOMATIC_CLASSIFIER_CHOICE: ClassifierChoice = {
  value: null,
  label: "Automatic (prefer Clef Flash, then Jev)",
};

/**
 * Credential-available classifiers, else the whole catalog. `Automatic` is
 * always first, so a chosen classifier is reversible.
 */
export const loadClassifierChoices = async (
  source: ClassifierSource,
): Promise<ClassifierChoice[]> => {
  let models: readonly ClassifierDescriptor[];
  try {
    const available = await source.getAvailableOfType("classifier");
    models = available.length > 0 ? available : source.getModelsOfType("classifier");
  } catch {
    // Discovery failure must not empty the picker.
    models = source.getModelsOfType("classifier");
  }
  const choices: ClassifierChoice[] = [AUTOMATIC_CLASSIFIER_CHOICE];
  const seen = new Set<string>();
  for (const model of models) {
    const value = `${model.provider}/${model.id}`;
    if (seen.has(value)) continue;
    seen.add(value);
    choices.push({ value, label: model.name ?? value });
  }
  return choices;
};

function classifierLabel(choices: readonly ClassifierChoice[], value: string | null): string {
  if (value === null) return AUTOMATIC_CLASSIFIER_CHOICE.label;
  return choices.find((choice) => choice.value === value)?.label ?? value;
}

function toggleSmartCompaction(config: TuiConfig): TuiConfig {
  return {
    ...config,
    smartCompaction: { ...config.smartCompaction, enabled: !config.smartCompaction.enabled },
  };
}

function cycleClassifier(config: TuiConfig, choices: readonly ClassifierChoice[]): TuiConfig {
  const currentIndex = choices.findIndex(
    (choice) => choice.value === config.smartCompaction.classifier,
  );
  const next = choices[(currentIndex + 1) % choices.length] ?? AUTOMATIC_CLASSIFIER_CHOICE;
  return { ...config, smartCompaction: { ...config.smartCompaction, classifier: next.value } };
}

/** Two-decimal display for the probability rows. */
const formatProbability = (value: number): string => value.toFixed(2);

function buildFeaturesItems(config: TuiConfig, copy: SettingsCopy): SettingItem[] {
  return [
    {
      id: "enabled",
      label: copy.labels.enabled,
      currentValue: config.enabled ? copy.values.on : copy.values.off,
    },
    {
      id: "vim",
      label: copy.labels.vim,
      currentValue: config.vim ? copy.values.on : copy.values.off,
    },
    {
      id: "settingsLanguage",
      label: copy.labels.language,
      currentValue: copy.values.languages[config.settingsLanguage],
    },
  ];
}

/** Integer display for the max-candidates row. */
const formatMaxCandidates = (value: number): string => String(value);

/** Integer display for the token threshold rows. */
const formatContextTokens = (value: number): string => String(value);

/** One editable numeric row: read, write, step and clamp live in one place. */
interface NumericField {
  readonly read: (config: TuiConfig) => number;
  readonly write: (config: TuiConfig, value: number) => TuiConfig;
  readonly format: (value: number) => string;
  readonly step: number;
  readonly integer: boolean;
  readonly normalize: (value: number) => number;
}

const probabilityField = (
  read: (config: TuiConfig) => number,
  write: (config: TuiConfig, value: number) => TuiConfig,
): NumericField => ({
  read,
  write,
  format: formatProbability,
  step: SMART_COMPACTION_PROBABILITY_STEP,
  integer: false,
  normalize: (value) => adjustSmartCompactionProbability(value, 0),
});

const NUMERIC_FIELDS = new Map<string, NumericField>([
  [
    "smartCompactionNeedsContextProbability",
    probabilityField(
      (config) => config.smartCompaction.needsContextProbabilityThreshold,
      (config, value) => ({
        ...config,
        smartCompaction: { ...config.smartCompaction, needsContextProbabilityThreshold: value },
      }),
    ),
  ],
  [
    "smartCompactionMinAnswerConfidence",
    probabilityField(
      (config) => config.smartCompaction.minAnswerConfidence,
      (config, value) => ({
        ...config,
        smartCompaction: { ...config.smartCompaction, minAnswerConfidence: value },
      }),
    ),
  ],
  [
    "smartCompactionMinContextTokens",
    {
      read: (config) => config.smartCompaction.minContextTokens,
      write: (config, value) => ({
        ...config,
        smartCompaction: { ...config.smartCompaction, minContextTokens: value },
      }),
      format: formatContextTokens,
      step: CONTEXT_TOKENS_STEP,
      integer: true,
      normalize: (value) =>
        adjustContextTokens(value, 0, MIN_CONTEXT_TOKENS_MIN, MIN_CONTEXT_TOKENS_MAX),
    },
  ],
  [
    "smartCompactionMinContextFraction",
    probabilityField(
      (config) => config.smartCompaction.minContextFraction,
      (config, value) => ({
        ...config,
        smartCompaction: { ...config.smartCompaction, minContextFraction: value },
      }),
    ),
  ],
  [
    "smartCompactionNudgeContextTokens",
    {
      read: (config) => config.smartCompaction.nudgeContextTokens,
      write: (config, value) => ({
        ...config,
        smartCompaction: { ...config.smartCompaction, nudgeContextTokens: value },
      }),
      format: formatContextTokens,
      step: CONTEXT_TOKENS_STEP,
      integer: true,
      normalize: (value) =>
        adjustContextTokens(value, 0, NUDGE_CONTEXT_TOKENS_MIN, NUDGE_CONTEXT_TOKENS_MAX),
    },
  ],
  [
    "smartCompactionNudgeContextFraction",
    probabilityField(
      (config) => config.smartCompaction.nudgeContextFraction,
      (config, value) => ({
        ...config,
        smartCompaction: { ...config.smartCompaction, nudgeContextFraction: value },
      }),
    ),
  ],
  [
    "smartCompactionMaxCandidates",
    {
      read: (config) => config.smartCompaction.maxCandidates,
      write: (config, value) => ({
        ...config,
        smartCompaction: { ...config.smartCompaction, maxCandidates: value },
      }),
      format: formatMaxCandidates,
      step: MAX_CANDIDATES_STEP,
      integer: true,
      normalize: (value) => adjustMaxCandidates(value, 0),
    },
  ],
]);

const parseNumericInput = (text: string, integer: boolean): number | undefined => {
  const trimmed = text.trim();
  const pattern = integer ? /^[+-]?\d+$/ : /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
  if (!pattern.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
};

function buildCompactionItems(
  config: TuiConfig,
  copy: SettingsCopy,
  choices: readonly ClassifierChoice[],
): SettingItem[] {
  return [
    {
      id: "smartCompactionEnabled",
      label: copy.labels.smartCompactionEnabled,
      currentValue: config.smartCompaction.enabled ? copy.values.on : copy.values.off,
    },
    {
      id: "smartCompactionClassifier",
      label: copy.labels.smartCompactionClassifier,
      currentValue: classifierLabel(choices, config.smartCompaction.classifier),
    },
    {
      id: "smartCompactionNeedsContextProbability",
      label: copy.labels.smartCompactionNeedsContextProbability,
      currentValue: formatProbability(config.smartCompaction.needsContextProbabilityThreshold),
    },
    {
      id: "smartCompactionMinAnswerConfidence",
      label: copy.labels.smartCompactionMinAnswerConfidence,
      currentValue: formatProbability(config.smartCompaction.minAnswerConfidence),
    },
    {
      id: "smartCompactionMinContextTokens",
      label: copy.labels.smartCompactionMinContextTokens,
      currentValue: formatContextTokens(config.smartCompaction.minContextTokens),
    },
    {
      id: "smartCompactionMinContextFraction",
      label: copy.labels.smartCompactionMinContextFraction,
      currentValue: formatProbability(config.smartCompaction.minContextFraction),
    },
    {
      id: "smartCompactionNudgeContextTokens",
      label: copy.labels.smartCompactionNudgeContextTokens,
      currentValue: formatContextTokens(config.smartCompaction.nudgeContextTokens),
    },
    {
      id: "smartCompactionNudgeContextFraction",
      label: copy.labels.smartCompactionNudgeContextFraction,
      currentValue: formatProbability(config.smartCompaction.nudgeContextFraction),
    },
    {
      id: "smartCompactionMaxCandidates",
      label: copy.labels.smartCompactionMaxCandidates,
      currentValue: formatMaxCandidates(config.smartCompaction.maxCandidates),
    },
  ];
}

function buildIconsItems(config: TuiConfig, copy: SettingsCopy): SettingItem[] {
  return [
    { id: "mode", label: copy.labels.iconMode, currentValue: copy.values.icons[config.icons.mode] },
  ];
}

function buildSegmentsItems(config: TuiConfig, copy: SettingsCopy): SettingItem[] {
  return buildFactItems("footer", config, copy);
}

function buildTelemetryItems(config: TuiConfig, copy: SettingsCopy): SettingItem[] {
  const flag = (value: boolean) => (value ? copy.values.on : copy.values.off);
  return [
    { id: "enabled", label: copy.labels.enabled, currentValue: flag(config.telemetry.enabled) },
    ...buildFactItems("notify", config, copy),
  ];
}

/** The registry's keyed facts for one surface, in registry order. */
function buildFactItems(
  surface: "footer" | "notify",
  config: TuiConfig,
  copy: SettingsCopy,
): SettingItem[] {
  const section: Record<string, boolean> =
    surface === "footer" ? config.footerSegments : config.telemetry;
  const flag = (value: boolean) => (value ? copy.values.on : copy.values.off);
  return factsFor(surface).flatMap((fact) => {
    const key = fact.key;
    if (key === undefined || fact.label === undefined) return [];
    const id = flagOf(key);
    return [{ id, label: fact.label, currentValue: flag(section[id] ?? false) }];
  });
}

function buildItems(
  tab: Tab,
  config: TuiConfig,
  choices: readonly ClassifierChoice[],
): SettingItem[] {
  const copy = COPY[config.settingsLanguage];
  switch (tab) {
    case "features":
      return buildFeaturesItems(config, copy);
    case "compaction":
      return buildCompactionItems(config, copy, choices);
    case "icons":
      return buildIconsItems(config, copy);
    case "segments":
      return buildSegmentsItems(config, copy);
    case "telemetry":
      return buildTelemetryItems(config, copy);
  }
}

function handleSettingChange(
  tab: Tab,
  itemId: string,
  config: TuiConfig,
  choices: readonly ClassifierChoice[],
): TuiConfig {
  if (tab === "features") {
    if (itemId === "enabled") return toggleEnabled(config);
    if (itemId === "vim") return toggleVim(config);
    if (itemId === "settingsLanguage") return toggleLanguage(config);
  }
  if (tab === "compaction") {
    if (itemId === "smartCompactionEnabled") return toggleSmartCompaction(config);
    if (itemId === "smartCompactionClassifier") return cycleClassifier(config, choices);
  }
  if (tab === "icons" && itemId === "mode") return cycleIconMode(config);
  if (tab === "segments") {
    return toggleSetting(config, itemId as keyof TuiConfig["footerSegments"]);
  }
  if (tab === "telemetry") {
    return toggleTelemetry(config, itemId as keyof TuiConfig["telemetry"]);
  }
  return config;
}

export interface SettingsUiHandle {
  render: (width: number) => readonly string[];
  invalidate: () => void;
  handleInput: (data: string) => void;
}

/**
 * Settings dialog for the tui extension (`/tui` command): tabbed list of
 * feature/icon/footer/telemetry switches, framed in the house rounded box.
 *
 * Closure factory: all mutable state (tab, config, selection, render cache)
 * lives in the factory closure, so the returned handle uses no `this` and
 * survives any wrapper-style hand-off into pi.
 */
export const makeSettingsUi = (
  theme: Theme,
  config: TuiConfig,
  classifierChoices: readonly ClassifierChoice[],
  hasTracker: boolean,
  onChange: (config: TuiConfig) => void,
  onClose: () => void,
  router: VimRouter["Service"],
  terminalRows: () => number = () => Number.POSITIVE_INFINITY,
): SettingsUiHandle => {
  const tabs = tabsFor(hasTracker);
  let tab: Tab = "features";
  let currentConfig = config;
  let selectList!: SelectList;
  let bordered!: ReturnType<typeof makeBorderedBox>;
  const selectedItemByTab: Partial<Record<Tab, string>> = {};
  const body = new Container();
  let cachedWidth: number | undefined;
  let cachedLines: readonly string[] | undefined;
  let cachedRows = terminalRows();
  let bodyWidth = 120;
  let compact = false;
  let editId: string | undefined;
  let editInput: Input | undefined;
  let editError: string | undefined;

  const cancelEdit = (): void => {
    const preferredItemId = editId;
    editId = undefined;
    editInput = undefined;
    editError = undefined;
    rebuild(preferredItemId);
  };

  const beginEdit = (itemId: string): void => {
    const field = NUMERIC_FIELDS.get(itemId);
    if (field === undefined) return;
    editId = itemId;
    editError = undefined;
    const input = new Input({
      prompt: "  Value: ",
      placeholder: field.format(field.read(currentConfig)),
      placeholderStyle: (text) => theme.fg("dim", text),
    });
    input.onSubmit = (text) => {
      const activeId = editId;
      const activeField = activeId === undefined ? undefined : NUMERIC_FIELDS.get(activeId);
      if (activeId === undefined || activeField === undefined) return;
      if (text.trim() === "") {
        cancelEdit();
        return;
      }
      const parsed = parseNumericInput(text, activeField.integer);
      if (parsed === undefined) {
        editError = COPY[currentConfig.settingsLanguage].invalidNumberHint;
        rebuild(activeId);
        return;
      }
      editId = undefined;
      editInput = undefined;
      editError = undefined;
      currentConfig = activeField.write(currentConfig, activeField.normalize(parsed));
      onChange(currentConfig);
      rebuild(activeId);
    };
    input.onEscape = () => {
      cancelEdit();
    };
    editInput = input;
    rebuild(itemId);
  };

  const adjustNumeric = (itemId: string, direction: 1 | -1): boolean => {
    const field = NUMERIC_FIELDS.get(itemId);
    if (field === undefined) return false;
    const next = field.normalize(field.read(currentConfig) + direction * field.step);
    currentConfig = field.write(currentConfig, next);
    onChange(currentConfig);
    rebuild(itemId);
    return true;
  };

  const applySetting = (itemId: string): void => {
    selectedItemByTab[tab] = itemId;
    if (NUMERIC_FIELDS.has(itemId)) {
      beginEdit(itemId);
      return;
    }
    currentConfig = handleSettingChange(tab, itemId, currentConfig, classifierChoices);
    onChange(currentConfig);
    rebuild(itemId);
  };

  const switchTab = (offset: number): void => {
    const idx = tabs.indexOf(tab);
    tab = tabs[(idx + offset + tabs.length) % tabs.length] ?? tab;
    rebuild();
  };

  const listRowBudget = (tabBarRows: number, hintRows: number): number => {
    const rows = terminalRows();
    // Mirror the dialog overlay: 80% of the terminal, clamped to the rows left
    // after its 1-row top and bottom margin.
    const overlayRows = Math.max(1, Math.min(Math.floor(rows * 0.8), rows - 2));
    // Top and bottom borders, the wrapped tab bar and hint; the editor adds one.
    const fixedRows = 2 + tabBarRows + hintRows + (editInput === undefined ? 0 : 1);
    return Math.max(0, Math.min(10, overlayRows - fixedRows));
  };

  const rebuild = (preferredItemId = selectedItemByTab[tab]): void => {
    const copy = COPY[currentConfig.settingsLanguage];
    body.clear();

    const tabBar = tabs
      .map((tabName) => {
        const active = tabName === tab;
        const label = active ? `[${copy.tabs[tabName]}]` : ` ${copy.tabs[tabName]} `;
        return active ? theme.fg("accent", label) : theme.fg("dim", label);
      })
      .join(" ");
    const tabBarView = new Text(tabBar, 0, 0);
    const tabBarRows = tabBarView.render(bodyWidth).length;
    body.addChild(tabBarView);

    const items = buildItems(tab, currentConfig, classifierChoices).map(
      (item) =>
        ({
          value: item.id,
          label: compact ? `${item.label}: ${item.currentValue}` : item.label,
          description: compact ? undefined : item.currentValue,
        }) as SelectItem,
    );
    const hintText = editId === undefined ? copy.hint : (editError ?? copy.editHint);
    const hint = new Text(theme.fg(editError === undefined ? "dim" : "warning", hintText), 0, 0);
    const hintRows = hint.render(bodyWidth).length;
    const budget = listRowBudget(tabBarRows, hintRows);
    // SelectList adds a scroll-info line when some rows are out of view.
    const maxVisible = Math.min(
      items.length,
      Math.max(1, budget - (items.length > budget ? 1 : 0)),
    );
    selectList = new SelectList(
      items,
      maxVisible,
      {
        selectedPrefix: (t) => theme.fg("accent", t),
        selectedText: (t) => theme.fg("accent", t),
        description: (t) => theme.fg("muted", t),
        scrollInfo: (t) => theme.fg("dim", t),
        noMatch: (t) => theme.fg("warning", t),
      },
      // The compaction labels are longer than the default primary column
      // (`Compaction minimum (window fraction)` is 35 cells); widen it so the
      // row reads whole at a normal terminal width.
      { maxPrimaryColumnWidth: 40 },
    );
    const selectedIndex = items.findIndex((item) => item.value === preferredItemId);
    if (selectedIndex >= 0) {
      selectList.setSelectedIndex(selectedIndex);
    }
    const selectedValue = selectList.getSelectedItem()?.value;
    if (selectedValue === undefined) delete selectedItemByTab[tab];
    else selectedItemByTab[tab] = selectedValue;
    selectList.onSelectionChange = (item) => {
      selectedItemByTab[tab] = item.value;
    };
    selectList.onSelect = (item) => {
      applySetting(item.value);
    };
    selectList.onCancel = () => {
      onClose();
    };
    if (budget > 0) {
      body.addChild({
        render: (width: number): string[] => selectList.render(width).slice(0, budget),
        invalidate: () => {
          selectList.invalidate();
        },
      });
    }
    if (editInput !== undefined && editId !== undefined) {
      body.addChild(editInput);
    }
    body.addChild(hint);

    bordered = makeBorderedBox(body, theme, {
      label: theme.style(copy.title, { fg: "accent", bold: true }),
      bg: "customMessageBg",
    });
    cachedWidth = undefined;
    cachedLines = undefined;
  };

  /**
   * Move the list selection by `offset` items, wrapping around at both ends.
   * This is the consumer that maps a router navigation intent onto the
   * widget's own cursor/wrap state. The settings UI injects an always-true
   * gate for its own router instance, so j/k drive this unconditionally
   * (h/l drive switchTab) with or without the vim toggle.
   */
  const moveSelection = (offset: number): void => {
    const items = buildItems(tab, currentConfig, classifierChoices);
    if (items.length === 0) return;
    const currentIndex = items.findIndex((item) => item.id === selectList.getSelectedItem()?.value);
    const nextIndex = (currentIndex + offset + items.length) % items.length;
    selectList.setSelectedIndex(nextIndex);
    const item = items[nextIndex];
    if (item !== undefined) selectedItemByTab[tab] = item.id;
  };

  const handleInput = (data: string): void => {
    if (editId !== undefined && editInput !== undefined) {
      if (matchesKey(data, Key.escape)) {
        cancelEdit();
        invalidate();
        return;
      }
      editInput.handleInput(data);
      invalidate();
      return;
    }
    const intent = router.decodeNavigation(data);
    if (intent?.kind === "move") {
      if (intent.dir === "down") moveSelection(1);
      else if (intent.dir === "up") moveSelection(-1);
      else if (intent.dir === "right") switchTab(1);
      else if (intent.dir === "left") switchTab(-1);
      invalidate();
      return;
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      switchTab(1);
      invalidate();
      return;
    }
    if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      switchTab(-1);
      invalidate();
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
      onClose();
      return;
    }
    if (matchesKey(data, Key.space) || data === " ") {
      const selected = selectList.getSelectedItem();
      if (selected !== null) applySetting(selected.value);
    } else if (data === "+" || data === "=" || data === "-" || data === "_") {
      const selected = selectList.getSelectedItem()?.value;
      const direction: 1 | -1 = data === "+" || data === "=" ? 1 : -1;
      if (selected === undefined || !adjustNumeric(selected, direction)) {
        selectList.handleInput?.(data);
      }
    } else {
      selectList.handleInput?.(data);
    }
    invalidate();
  };

  const render = (width: number): readonly string[] => {
    // The body renders at contentWidth = width - 4 (2 rails + 2×paddingX),
    // mirroring makeBorderedBox's default paddingX of 1.
    const nextBodyWidth = Math.max(1, width - 4);
    const widthCompact = nextBodyWidth <= 60;
    const rows = terminalRows();
    const rowsChanged = rows !== cachedRows;
    const widthChanged = nextBodyWidth !== bodyWidth || widthCompact !== compact;
    if (rowsChanged) cachedRows = rows;
    bodyWidth = nextBodyWidth;
    compact = widthCompact;
    if (rowsChanged || widthChanged) rebuild();
    if (cachedLines !== undefined && cachedWidth === width) return cachedLines;
    cachedWidth = width;
    cachedLines = bordered.render(width);
    return cachedLines;
  };

  const invalidate = (): void => {
    cachedWidth = undefined;
    cachedLines = undefined;
    bordered.invalidate();
  };

  rebuild();

  return { render, invalidate, handleInput };
};

export function registerSettingsCommand(
  pi: ExtensionAPI,
  hooks: {
    getConfig: () => TuiConfig;
    onConfigChanged: (config: TuiConfig) => void;
  },
  router: VimRouter["Service"],
): void {
  pi.registerCommand("tui", {
    description: "Open the tui settings UI",
    handler: async (_args, ctx: ExtensionContext) => {
      if (!ctx.hasUI) return;
      const choices = await loadClassifierChoices(ctx.modelRegistry);
      const hasTracker = hasTrackerExtension(pi);
      await ctx.ui.custom<void>(
        (tui: TUI, theme, _kb, done) => {
          const ui = makeSettingsUi(
            theme,
            hooks.getConfig(),
            choices,
            hasTracker,
            (config) => hooks.onConfigChanged(config),
            () => done(undefined),
            router,
            () => tui.terminal.rows,
          );
          return {
            render: (w: number) => ui.render(w),
            invalidate: () => ui.invalidate(),
            handleInput: (data: string) => {
              ui.handleInput(data);
              tui.requestRender();
            },
          };
        },
        {
          overlay: true,
          overlayOptions: {
            width: "60%",
            minWidth: 44,
            maxHeight: "80%",
            anchor: "center",
            margin: 1,
          },
        },
      );
    },
  });
}
