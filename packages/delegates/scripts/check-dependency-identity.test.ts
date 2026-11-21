import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import {
  checkDependencyIdentity,
  findSharedCopies,
  formatDuplicateReport,
  SHARED_PACKAGES,
} from "./check-dependency-identity.ts";

const WORKSPACE_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const writePackage = async (
  root: string,
  tree: string,
  name: string,
  version: string,
): Promise<string> => {
  const dir = join(root, tree, "node_modules", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, version }));
  return dir;
};

it("the workspace resolves one realpath per shared package", () => {
  const copies = findSharedCopies(WORKSPACE_ROOT);
  const duplicates = formatDuplicateReport(copies);
  assert.deepStrictEqual(duplicates, "");
  for (const name of SHARED_PACKAGES) {
    const found = copies.get(name) ?? [];
    assert.strictEqual(found.length, 1, `${name}: ${JSON.stringify(found)}`);
  }
});

it("the identity check names both copies in sibling workspace packages", async () => {
  const root = await mkdtemp(join(tmpdir(), "delegates-identity-"));
  const first = await writePackage(root, "packages/a", "@earendil-works/pi-ai", "1.6.0");
  const second = await writePackage(root, "packages/b", "@earendil-works/pi-ai", "1.5.0");

  const report = formatDuplicateReport(findSharedCopies(root));
  assert.ok(report.includes(first), report);
  assert.ok(report.includes(second), report);
  assert.ok(report.includes("1.6.0"), report);
  assert.ok(report.includes("1.5.0"), report);

  const checked = await checkDependencyIdentity(root);
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.report.includes(first), checked.report);
  assert.ok(checked.report.includes(second), checked.report);
});
