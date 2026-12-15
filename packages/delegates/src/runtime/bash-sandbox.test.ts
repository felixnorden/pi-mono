/* oxlint-disable effecttsgo/async-function -- the tool calls are promise-shaped host APIs */
/* oxlint-disable effecttsgo/global-json -- a failed assertion prints the mask list as JSON */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Option, String as EffectString } from "effect";
import {
  chmodPath,
  fileSystemService,
  join,
  makeDir,
  makeTempDir,
  readText,
  realPath,
  runFileSystem,
  writeText,
  existsPath,
} from "../../test-support/platform.ts";
import { callingApi, resultText } from "../../test-support/child-tools.ts";
import type { ResolvedPolicy } from "../transport/contract.ts";
import {
  bashSandboxPlan,
  bwrapMasks,
  globToRegex,
  sandboxBashTool,
  seatbeltProfile,
  type BashMask,
} from "./bash-sandbox.ts";

const policyOf = (roots: {
  readonly deny: readonly string[];
  readonly allow?: readonly string[];
}): ResolvedPolicy => ({
  env: "inherit",
  paths: { deny: roots.deny, allow: roots.allow ?? [] },
});

/** A Linux-only test skips Windows, where bwrap is unavailable and the helper is not used. */
const linuxHost = process.platform !== "win32";
const unprivilegedLinuxHost = linuxHost && process.getuid?.() !== 0;

/** A fake bwrap on PATH that records its arguments and runs the wrapped shell command. */
const fakeBwrap = async (dir: string, log: string): Promise<{ readonly bin: string }> => {
  const bin = join(dir, "bin");
  await makeDir(bin);
  const bwrap = join(bin, "bwrap");
  const quotedLog = `'${EffectString.replaceAll(log, "'", "'\\''")}'`;
  await writeText(
    bwrap,
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${quotedLog}\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--" ]; then\n    shift\n    exec "$@"\n  fi\n  shift\ndone\nexit 0\n`,
  );
  await chmodPath(bwrap, 0o755);
  return { bin };
};

/** One tool execution through the child's real execution environment. */
const runCommand = async (
  tool: ReturnType<typeof sandboxBashTool>,
  cwd: string,
  command: string,
): Promise<{ readonly isError: boolean; readonly text: string }> => {
  const result = await tool.execute({ command }, callingApi(cwd), BACKGROUND_CONTEXT);
  return {
    isError: "isError" in result && result.isError === true,
    text: resultText(result),
  };
};

it("the bash sandbox refuses a denied path, honours an allow, and keeps ordinary commands", async () => {
  const dir = await realPath(await makeTempDir("delegates-sandbox-"));
  const vault = join(dir, "vault");
  await makeDir(vault);
  await writeText(join(vault, "secret.txt"), "sandbox-secret");
  await writeText(join(vault, "allowed.txt"), "allowed-content");
  await writeText(join(dir, "ordinary.txt"), "ordinary-content");
  const policy = policyOf({ deny: [vault], allow: [join(vault, "allowed.txt")] });

  const plan = bashSandboxPlan(policy);
  if (plan.kind !== "command") return;
  const tool = sandboxBashTool(policy, { filesystem: await fileSystemService() });

  const denied = await runCommand(tool, dir, `cat ${join(vault, "secret.txt")}`);
  assert.ok(!EffectString.includes(denied.text, "sandbox-secret"), denied.text);

  const allowed = await runCommand(tool, dir, `cat ${join(vault, "allowed.txt")}`);
  assert.ok(EffectString.includes(allowed.text, "allowed-content"), allowed.text);

  const ordinary = await runCommand(tool, dir, `cat ${join(dir, "ordinary.txt")}`);
  assert.ok(EffectString.includes(ordinary.text, "ordinary-content"), ordinary.text);

  const echo = await runCommand(tool, dir, "echo sandbox-ok");
  assert.strictEqual(echo.isError, false, echo.text);
  assert.ok(EffectString.includes(echo.text, "sandbox-ok"), echo.text);

  const marker = join(vault, "new.txt");
  await runCommand(tool, dir, `touch ${marker}`);
  assert.strictEqual(
    await existsPath(marker),
    false,
    "a write inside the denied root reached the host",
  );
});

it("globToRegex matches repeated ** segments", () => {
  const regex = new RegExp(globToRegex("/foo/**/**/bar"));
  assert.ok(regex.test("/foo/bar"), regex.source);
  assert.ok(regex.test("/foo/a/bar"), regex.source);
  assert.ok(regex.test("/foo/a/b/bar"), regex.source);
});

it("the bash sandbox applies a glob deny root and its allow root", async () => {
  const dir = await realPath(await makeTempDir("delegates-sandbox-glob-"));
  const nested = join(dir, "a", "b");
  await makeDir(nested);
  await writeText(join(nested, "private.secret"), "glob-secret");
  await writeText(join(nested, "public.secret"), "public-content");
  const policy = policyOf({
    deny: [join(dir, "**", "*.secret")],
    allow: [join(dir, "**", "public.secret")],
  });

  const plan = bashSandboxPlan(policy);
  if (plan.kind !== "command") return;
  const tool = sandboxBashTool(policy, { filesystem: await fileSystemService() });

  const denied = await runCommand(tool, dir, `cat ${join(nested, "private.secret")}`);
  assert.ok(!EffectString.includes(denied.text, "glob-secret"), denied.text);

  const allowed = await runCommand(tool, dir, `cat ${join(nested, "public.secret")}`);
  assert.ok(EffectString.includes(allowed.text, "public-content"), allowed.text);
});

it.skipIf(!linuxHost)(
  "bwrap masks a denied directory and does not mask its allowed path",
  async () => {
    const dir = await realPath(await makeTempDir("delegates-bwrap-masks-"));
    const vault = join(dir, "vault");
    const nested = join(vault, "nested");
    await makeDir(nested);
    await writeText(join(vault, "secret.txt"), "secret");
    await writeText(join(vault, "allowed.txt"), "allowed");
    await writeText(join(nested, "deep.secret"), "deep");

    const literal = policyOf({ deny: [vault], allow: [join(vault, "allowed.txt")] });
    const literalMasks = await runFileSystem(bwrapMasks(literal));
    assert.ok(
      EffectArray.some(literalMasks, (mask) => mask.path === vault && mask.kind === "dir"),
      JSON.stringify(literalMasks),
    );
    assert.ok(
      !EffectArray.some(literalMasks, (mask: BashMask) => mask.path === join(vault, "allowed.txt")),
      JSON.stringify(literalMasks),
    );

    const glob = policyOf({
      deny: [join(dir, "**", "*.secret")],
      allow: [join(vault, "allowed.txt")],
    });
    const globMasks = await runFileSystem(bwrapMasks(glob));
    assert.ok(
      EffectArray.some(
        globMasks,
        (mask) => mask.path === join(nested, "deep.secret") && mask.kind === "file",
      ),
      JSON.stringify(globMasks),
    );
  },
);

it.skipIf(!linuxHost)(
  "the Linux sandbox rebuilds its bwrap masks for every bash call",
  async () => {
    const dir = await realPath(await makeTempDir("delegates-bwrap-refresh-"));
    const secret = join(dir, "secret.pem");
    const log = join(dir, "bwrap.log");
    const { bin } = await fakeBwrap(dir, log);
    const tool = sandboxBashTool(policyOf({ deny: [secret] }), {
      platform: "linux",
      env: { PATH: bin },
      filesystem: await fileSystemService(),
    });

    const first = await runCommand(tool, dir, "true");
    assert.strictEqual(first.isError, false, first.text);
    assert.ok(
      !EffectString.includes(await readText(log), secret),
      "the first call had no mask before the denied file existed",
    );

    await writeText(secret, "created-later");
    const second = await runCommand(tool, dir, "true");
    assert.strictEqual(second.isError, false, second.text);
    const logged = await readText(log);
    assert.ok(
      EffectString.includes(logged, "--ro-bind") && EffectString.includes(logged, secret),
      logged,
    );
  },
);

it.skipIf(!unprivilegedLinuxHost)(
  "the Linux sandbox masks an unlistable directory instead of refusing bash",
  async () => {
    const dir = await realPath(await makeTempDir("delegates-bwrap-scan-"));
    const locked = join(dir, "locked");
    const allowed = join(locked, "allowed.txt");
    await makeDir(locked);
    await writeText(join(locked, ".secret"), "hidden");
    await writeText(allowed, "visible");
    await chmodPath(locked, 0o111);
    const log = join(dir, "bwrap.log");
    const { bin } = await fakeBwrap(dir, log);
    const policy = policyOf({
      deny: [join(dir, "**", "*.secret")],
      allow: [allowed],
    });

    const masks = await runFileSystem(bwrapMasks(policy));
    assert.ok(
      EffectArray.some(masks, (mask) => mask.path === locked && mask.kind === "dir"),
      JSON.stringify(masks),
    );
    const tool = sandboxBashTool(policy, {
      platform: "linux",
      env: { PATH: bin },
      filesystem: await fileSystemService(),
    });
    const result = await runCommand(tool, dir, "echo bash-allowed");
    assert.strictEqual(result.isError, false, result.text);
    assert.ok(EffectString.includes(result.text, "bash-allowed"), result.text);
    const logged = await readText(log);
    assert.ok(
      EffectString.includes(logged, "--tmpfs") && EffectString.includes(logged, locked),
      logged,
    );
    assert.ok(
      EffectString.includes(logged, "--bind") && EffectString.includes(logged, allowed),
      "an allowed path under an unlistable directory was not restored",
    );
  },
);

it.skipIf(!unprivilegedLinuxHost)(
  "the Linux sandbox does not mask an unlistable directory no deny root can reach",
  async () => {
    const dir = await realPath(await makeTempDir("delegates-bwrap-unrelated-"));
    const unrelated = join(dir, "unrelated");
    await makeDir(unrelated);
    await writeText(join(unrelated, "ordinary.txt"), "ordinary");
    await chmodPath(unrelated, 0o111);
    const policy = policyOf({ deny: [join(dir, "*.secret")] });

    const masks = await runFileSystem(bwrapMasks(policy));
    assert.ok(
      !EffectArray.some(masks, (mask) => mask.path === unrelated),
      `an unrelated unlistable directory was masked: ${JSON.stringify(masks)}`,
    );
  },
);

it("the seatbelt profile denies every deny root and allows each allow root after it", async () => {
  const dir = await realPath(await makeTempDir("delegates-seatbelt-profile-"));
  const policy = policyOf({
    deny: [join(dir, "vault")],
    allow: [join(dir, "vault", "allowed.txt")],
  });
  const profile = seatbeltProfile(policy);
  assert.ok(EffectString.includes(profile, "(deny file-read* file-write* (regex"), profile);
  assert.ok(EffectString.includes(profile, "(allow file-read* file-write* (regex"), profile);
  const denyAt = Option.getOrElse(
    EffectString.indexOf(profile, "(deny file-read* file-write* (regex"),
    () => -1,
  );
  const allowAt = Option.getOrElse(
    EffectString.indexOf(profile, "(allow file-read* file-write* (regex"),
    () => -1,
  );
  assert.ok(denyAt >= 0 && allowAt > denyAt, profile);
});

it("a missing OS sandbox refuses bash without running the command", async () => {
  const dir = await realPath(await makeTempDir("delegates-sandbox-missing-"));
  const marker = join(dir, "marker");
  const policy = policyOf({ deny: [join(dir, "denied")] });

  for (const tool of [
    sandboxBashTool(policy, { platform: "win32" }),
    sandboxBashTool(policy, { platform: "darwin", exists: () => false }),
    sandboxBashTool(policy, { platform: "linux", exists: () => false }),
  ]) {
    const result = await runCommand(tool, dir, `touch ${marker}`);
    assert.strictEqual(result.isError, true, "an unavailable sandbox did not refuse bash");
    assert.ok(EffectString.includes(result.text, "sandbox is unavailable"), result.text);
    assert.strictEqual(await existsPath(marker), false, "bash ran without a sandbox");
  }
});
