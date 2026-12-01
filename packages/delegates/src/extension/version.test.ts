import { assert, it } from "@effect/vitest";
import { join, makeDir, makeTempDir, writeText } from "../../test-support/platform.ts";
import { readVersionSignals, resolveFromPackage, versionVerdict } from "./version.ts";

it("a version mismatch is refused and names both versions", () => {
  const verdict = versionVerdict({ durablePin: "1.6.0", hostResolved: "1.5.0" });
  assert.strictEqual(verdict.kind, "refused");
  if (verdict.kind !== "refused") return;
  for (const part of ["1.5.0", "1.6.0", "pi-durable", "pi update"]) {
    assert.ok(verdict.message.includes(part), verdict.message);
  }
});

it("a matching or unknown host version passes", () => {
  assert.deepStrictEqual(versionVerdict({ durablePin: "1.6.0", hostResolved: "1.6.0" }), {
    kind: "clear",
  });
  assert.deepStrictEqual(versionVerdict({ durablePin: "1.6.0", hostResolved: undefined }), {
    kind: "clear",
    note: "unverified",
  });
});

it("reads durable's pin and the host's installed pi-ai", async () => {
  const root = await makeTempDir("delegates-version-");
  const durableDir = join(root, "durable");
  const hostDir = join(root, "host");
  const piAiDir = join(root, "pi-ai");
  await makeDir(durableDir);
  await makeDir(hostDir);
  await makeDir(piAiDir);
  const durable = join(durableDir, "package.json");
  const host = join(hostDir, "package.json");
  const piAi = join(piAiDir, "package.json");
  await writeText(
    durable,
    JSON.stringify({ version: "1.6.1", dependencies: { "@earendil-works/pi-ai": "1.6.0" } }),
  );
  await writeText(
    host,
    JSON.stringify({ version: "1.6.0", dependencies: { "@earendil-works/pi-ai": "1.6.0" } }),
  );
  await writeText(piAi, JSON.stringify({ version: "1.5.0" }));
  const signals = readVersionSignals((specifier) =>
    specifier.includes("pi-durable")
      ? durable
      : specifier.includes("pi-coding-agent")
        ? host
        : specifier.includes("pi-ai")
          ? piAi
          : undefined,
  );
  assert.deepStrictEqual(signals, { durablePin: "1.6.0", hostResolved: "1.5.0" });
});

it("reads pi-ai from the host copy, not the extension's nested copy", async () => {
  const root = await makeTempDir("delegates-version-host-");
  const durableDir = join(root, "durable");
  const hostDir = join(root, "host");
  const nestedDir = join(root, "extension", "pi-ai");
  const hostAiDir = join(hostDir, "node_modules", "@earendil-works", "pi-ai");
  await makeDir(durableDir);
  await makeDir(hostAiDir);
  await makeDir(nestedDir);
  const durable = join(durableDir, "package.json");
  const host = join(hostDir, "package.json");
  const nested = join(nestedDir, "package.json");
  const hostAi = join(hostAiDir, "package.json");
  await writeText(
    durable,
    JSON.stringify({ version: "1.6.1", dependencies: { "@earendil-works/pi-ai": "1.6.0" } }),
  );
  await writeText(
    host,
    JSON.stringify({ version: "1.6.0", dependencies: { "@earendil-works/pi-ai": "1.5.0" } }),
  );
  await writeText(nested, JSON.stringify({ version: "1.6.0" }));
  await writeText(hostAi, JSON.stringify({ version: "1.5.0" }));
  const signals = readVersionSignals((specifier, parent) => {
    if (specifier === "@earendil-works/pi-durable") return durable;
    if (specifier === "@earendil-works/pi-coding-agent") return host;
    if (specifier === "@earendil-works/pi-ai") return parent === host ? hostAi : nested;
    return undefined;
  });
  assert.deepStrictEqual(signals, { durablePin: "1.6.0", hostResolved: "1.5.0" });
  assert.strictEqual(versionVerdict(signals).kind, "refused");
});

it("a malformed manifest reads as unverified", async () => {
  const root = await makeTempDir("delegates-version-bad-");
  const durableDir = join(root, "durable");
  const hostDir = join(root, "host");
  await makeDir(durableDir);
  await makeDir(hostDir);
  const durable = join(durableDir, "package.json");
  const host = join(hostDir, "package.json");
  // A version that is not a string and a dependency map that is not a map.
  await writeText(durable, JSON.stringify({ version: 5 }));
  await writeText(host, JSON.stringify({ dependencies: "x" }));
  const signals = readVersionSignals((specifier) => {
    if (specifier === "@earendil-works/pi-durable") return durable;
    if (specifier === "@earendil-works/pi-coding-agent") return host;
    return undefined;
  });
  assert.deepStrictEqual(signals, { durablePin: undefined, hostResolved: undefined });
  assert.deepStrictEqual(versionVerdict(signals), { kind: "clear", note: "unverified" });
});

it("resolves the installed manifests through the real package graph", () => {
  const signals = readVersionSignals(resolveFromPackage);
  assert.match(signals.durablePin ?? "", /^\d+\.\d+\.\d+/, String(signals.durablePin));
  assert.match(signals.hostResolved ?? "", /^\d+\.\d+\.\d+/, String(signals.hostResolved));
  assert.strictEqual(signals.durablePin, signals.hostResolved);
  assert.deepStrictEqual(versionVerdict(signals), { kind: "clear" });
});
