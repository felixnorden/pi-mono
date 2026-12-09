/* oxlint-disable effecttsgo/global-json, effecttsgo/node-builtin-import, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-record, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { CORPUS_VERSION } from "./corpus.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

const read = (name: string): string => readFileSync(join(HERE, "..", name), "utf8");

describe("the README eval table", () => {
  it("names every registered eval script", () => {
    const scripts = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    const readme = read("README.md");
    const evalScripts = Object.keys(scripts.scripts).filter((name) => name.startsWith("eval:"));
    for (const name of evalScripts) {
      assert.ok(readme.includes(`bun run ${name}`), `README is missing ${name}`);
    }
  });

  it("documents the vocabulary words the product uses", () => {
    const readme = read("README.md").toLowerCase();
    for (const word of [
      "item",
      "list",
      "dependency",
      "reference",
      "product",
      "group",
      "next",
      "strict",
    ]) {
      assert.ok(readme.includes(`| ${word}`), `README vocabulary is missing ${word}`);
    }
  });

  it("describes both corpora and the union promotion", () => {
    const readme = read("README.md");
    assert.match(readme, /evals\/data`? is frozen/);
    assert.match(readme, new RegExp(`evals/data/${CORPUS_VERSION}`));
    assert.match(readme, new RegExp(`${CORPUS_VERSION}-evidence`));
    assert.match(readme, /local audit trail/);
    assert.match(readme, /privacy\.test\.ts/);
    assert.match(readme, /union/i);
  });

  it("documents the stored case shape and the boundary outcome", () => {
    const readme = read("README.md");
    for (const field of ["groups", "markerId", "strict", "marker", "justCompleted", "chunk"]) {
      assert.ok(readme.includes(`\`${field}\``), `README is missing the stored field ${field}`);
    }
    for (const outcome of ["floor-veto", "mid-component", "proven", "unproven", "truncated"]) {
      assert.ok(readme.includes(outcome), `README is missing the outcome ${outcome}`);
    }
    assert.match(readme, /stores only the classifier path/);
  });

  it("documents the nine-key settings table and the deferred labeling", () => {
    const readme = read("README.md");
    for (const key of [
      "minContextTokens",
      "minContextFraction",
      "nudgeContextTokens",
      "nudgeContextFraction",
    ]) {
      assert.ok(readme.includes(key), `README is missing the setting ${key}`);
    }
    for (const label of [
      "Compaction minimum (tokens)",
      "Context warning (window fraction)",
      "Max items judged",
      "Minimum answer confidence",
    ]) {
      assert.ok(readme.includes(label), `README is missing the row ${label}`);
    }
    assert.match(readme, /named follow-up/);
    assert.match(readme, /10 or more labeled firings/);
  });

  it("states both caps of maxCandidates", () => {
    const readme = read("README.md");
    assert.match(readme, /maxCandidates` bounds the\s+classifier input/);
    assert.match(readme, /The same cap bounds a closed chunk/);
    assert.match(readme, /never partly\s+summarised/);
  });
});

describe("the README matches the schema and the renderer", () => {
  it("states the six-field item shape", () => {
    const readme = read("README.md");
    assert.ok(readme.includes("`{title, description?, refs?, produces?, deps?, groups?}`"));
  });

  it("names groups in both update-form field lists", () => {
    const readme = read("README.md");
    assert.ok(readme.includes("`title`/`description`/`refs`/`produces`/`done`/`deps`/`groups`"));
    assert.ok(
      readme.includes(
        "`[{item_id, title?, description?, refs?, produces?, done?, deps?, groups?}, ...]`",
      ),
    );
  });

  it("prints the bare waiting-on id the renderer emits", () => {
    const readme = read("README.md");
    assert.ok(readme.includes("`(waiting on #1)`"));
    assert.ok(!readme.includes("waiting on #Work:1"));
  });

  it("prints the group gutter the widget and the overlay draw", () => {
    const readme = read("README.md");
    assert.match(readme, /`│1` the\s+members between/, "README is missing the middle bar");
    assert.match(readme, /`╭1` marks the\s+first member/);
    assert.match(readme, /`╰1` the\s+last/);
    assert.match(readme, /the same\s+bar/, "README does not name the overlay");
    assert.match(readme, /on every open row of a grouped list,\s+member or not/);
  });
});
