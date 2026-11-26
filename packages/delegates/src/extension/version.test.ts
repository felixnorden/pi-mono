import { assert, it } from "@effect/vitest";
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
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "delegates-version-"));
  const durableDir = join(root, "durable");
  const hostDir = join(root, "host");
  const piAiDir = join(root, "pi-ai");
  await mkdir(durableDir, { recursive: true });
  await mkdir(hostDir, { recursive: true });
  await mkdir(piAiDir, { recursive: true });
  const durable = join(durableDir, "package.json");
  const host = join(hostDir, "package.json");
  const piAi = join(piAiDir, "package.json");
  await writeFile(
    durable,
    JSON.stringify({ version: "1.6.1", dependencies: { "@earendil-works/pi-ai": "1.6.0" } }),
  );
  await writeFile(
    host,
    JSON.stringify({ version: "1.6.0", dependencies: { "@earendil-works/pi-ai": "1.6.0" } }),
  );
  await writeFile(piAi, JSON.stringify({ version: "1.5.0" }));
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
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "delegates-version-host-"));
  const durableDir = join(root, "durable");
  const hostDir = join(root, "host");
  const nestedDir = join(root, "extension", "pi-ai");
  const hostAiDir = join(hostDir, "node_modules", "@earendil-works", "pi-ai");
  await mkdir(durableDir, { recursive: true });
  await mkdir(hostAiDir, { recursive: true });
  await mkdir(nestedDir, { recursive: true });
  const durable = join(durableDir, "package.json");
  const host = join(hostDir, "package.json");
  const nested = join(nestedDir, "package.json");
  const hostAi = join(hostAiDir, "package.json");
  await writeFile(
    durable,
    JSON.stringify({ version: "1.6.1", dependencies: { "@earendil-works/pi-ai": "1.6.0" } }),
  );
  await writeFile(
    host,
    JSON.stringify({ version: "1.6.0", dependencies: { "@earendil-works/pi-ai": "1.5.0" } }),
  );
  await writeFile(nested, JSON.stringify({ version: "1.6.0" }));
  await writeFile(hostAi, JSON.stringify({ version: "1.5.0" }));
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
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "delegates-version-bad-"));
  const durableDir = join(root, "durable");
  const hostDir = join(root, "host");
  await mkdir(durableDir, { recursive: true });
  await mkdir(hostDir, { recursive: true });
  const durable = join(durableDir, "package.json");
  const host = join(hostDir, "package.json");
  // A version that is not a string and a dependency map that is not a map.
  await writeFile(durable, JSON.stringify({ version: 5 }));
  await writeFile(host, JSON.stringify({ dependencies: "x" }));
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
