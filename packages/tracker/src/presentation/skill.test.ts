/* oxlint-disable effecttsgo/global-json, effecttsgo/node-builtin-import, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
/**
 * The skill's guard. One file, shipped, advertised, and still carrying the facts it
 * exists to teach. The ban list is read out of the vocabulary suite's own text:
 * importing that module would re-register its suite under `isolate: false`.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { TRACKER_TOOL_METADATA } from "./tool-metadata.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PACKAGE_ROOT = join(HERE, "..", "..");
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");

/** The one skill directory, as the manifest must declare and publish it. */
const SKILL_DIR = "skills/tracker-workflow";

const read = (path: string): string => readFileSync(join(PACKAGE_ROOT, path), "utf8");
/** Whitespace collapsed, so the formatter's wrapping never breaks a pin. */
const flat = (text: string): string => text.replace(/\s+/g, " ");
const skillText = (): string => flat(read(`${SKILL_DIR}/SKILL.md`));

const manifest = JSON.parse(read("package.json")) as {
  readonly files: readonly string[];
  readonly pi: { readonly skills: readonly string[] };
};

/** The seventeen internal words, taken as data from the suite that owns them. */
const bannedWords = (): readonly string[] => {
  const source = readFileSync(join(HERE, "vocabulary.test.ts"), "utf8");
  const open = source.indexOf("const INTERNAL_WORDS = [");
  expect(open, "vocabulary.test.ts no longer declares INTERNAL_WORDS").toBeGreaterThanOrEqual(0);
  const close = source.indexOf("];", open);
  return [...source.slice(open, close).matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
};

/** The seven facts the skill exists to teach, as the substrings that prove each one. */
const ANCHORS: ReadonlyArray<readonly string[]> = [
  ["refuses work outside the active group", "compaction waits"],
  ["only after an item in the active list completes", "group has nothing open"],
  ["never finishes", "stops compaction"],
  ["descriptions survive"],
  ["about 400 characters"],
  ["keep the record after a compaction"],
  [".qrspi/plans/", ".qrspi/designs/", ".qrspi/outlines/"],
];

/** The routing description, as the skill advertises itself to a model. */
const DESCRIPTION =
  "Plan work with the tracker. This skill explains how groups, compaction and item state fit together. Use before creating items for a multi-step task.";

/** The frontmatter block, as pi's own loader extracts it. */
const frontmatterBlock = (): string => {
  const raw = read(`${SKILL_DIR}/SKILL.md`);
  const end = raw.indexOf("\n---", 3);
  expect(end, "SKILL.md has no closing frontmatter delimiter").toBeGreaterThan(0);
  return raw.slice(4, end);
};

describe("the workflow skill", () => {
  it("is one file at the declared path", () => {
    expect(readdirSync(join(PACKAGE_ROOT, SKILL_DIR))).toEqual(["SKILL.md"]);
  });

  it("names itself the way its directory is named", () => {
    expect(skillText()).toContain(`name: ${basename(SKILL_DIR)}`);
  });

  it("carries the routing description as its frontmatter", () => {
    expect(skillText()).toContain(
      `description: "Plan work with the tracker. This skill explains how groups, compaction and item state fit together. Use before creating items for a multi-step task."`,
    );
    // The quoted form is YAML: the words survive the parse with their colons.
    const parsed = parse(frontmatterBlock()) as { readonly description?: string };
    expect(parsed.description).toBe(DESCRIPTION);
  });

  it("carries no internal word", () => {
    const words = bannedWords();
    expect(words.length).toBeGreaterThanOrEqual(17);
    // The whole file, frontmatter included: an agent reads those lines too.
    const skill = read(`${SKILL_DIR}/SKILL.md`).toLowerCase();
    expect(words.filter((word) => skill.includes(word))).toEqual([]);
  });

  it("writes update only inside update_items", () => {
    expect(skillText().toLowerCase().replaceAll("update_items", "")).not.toContain("update");
  });

  it("keeps the seven facts it exists to teach", () => {
    const skill = skillText();
    for (const anchors of ANCHORS) {
      for (const anchor of anchors) {
        expect(skill, `the skill is missing: ${anchor}`).toContain(anchor);
      }
    }
  });

  it("reads actions, then the model, then the planning mapping", () => {
    const skill = skillText();
    const actions = skill.indexOf("one `items` entry per deliverable");
    const model = skill.indexOf("refuses work outside the active group");
    const mapping = skill.indexOf("A plan, a design or an outline is a product");
    expect(actions).toBeGreaterThanOrEqual(0);
    expect(actions).toBeLessThan(model);
    expect(model).toBeLessThan(mapping);
  });

  it("names a README section that exists", () => {
    expect(read("README.md")).toContain("### Smart compaction");
  });

  it("meets the frontmatter rules the skill format defines", () => {
    const name = basename(SKILL_DIR);
    expect(name).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(name).not.toMatch(/anthropic|claude/);
    // The description line as written: never flattened, never wrapped.
    const description = read(`${SKILL_DIR}/SKILL.md`).match(/^description: (.*)$/m)?.[1] ?? "";
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).not.toContain("<");
  });

  it("frontmatter parses as YAML, so pi can advertise it", () => {
    const parsed = parse(frontmatterBlock()) as {
      readonly name?: string;
      readonly description?: string;
    };
    expect(parsed.name).toBe(basename(SKILL_DIR));
    expect(parsed.description).toBe(DESCRIPTION);
  });
});

describe("the skill's publication", () => {
  it("declares the skill directory in the manifest", () => {
    expect(manifest.pi.skills).toEqual(["./skills/tracker-workflow"]);
  });

  it("publishes the skill directory", () => {
    expect(manifest.files).toContain("skills/tracker-workflow");
  });
});

describe("the skill's route", () => {
  it("is linked from the README, and the link resolves here", () => {
    const url =
      "https://github.com/felixnorden/pi-mono/blob/main/packages/tracker/skills/tracker-workflow/SKILL.md";
    expect(read("README.md")).toContain(url);
    const suffix = url.split("/blob/main/")[1] ?? "";
    expect(suffix).toBe("packages/tracker/skills/tracker-workflow/SKILL.md");
    expect(existsSync(join(REPO_ROOT, suffix))).toBe(true);
  });

  it("is named by both pointer sentences, under the name the manifest declares", () => {
    const declared = (manifest.pi.skills[0] ?? "").replace(/^\.\//, "").split("/").pop() ?? "";
    expect(declared).toBe(basename(SKILL_DIR));
    expect(TRACKER_TOOL_METADATA.description).toContain(`load the ${declared} skill.`);
    const routing = TRACKER_TOOL_METADATA.promptGuidelines.filter((text) =>
      text.includes(declared),
    );
    expect(routing).toHaveLength(1);
    expect(routing[0]).toContain("by loading the");
  });

  it("is named by the maintenance line, with the probe record", () => {
    const agents = read("AGENTS.md");
    expect(agents).toContain("skills/tracker-workflow/SKILL.md");
    expect(agents).toContain("docs/handoffs/tracker-workflow-probe.md");
  });
});
