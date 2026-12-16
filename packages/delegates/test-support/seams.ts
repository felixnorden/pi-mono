/* oxlint-disable effecttsgo/async-function -- `openTestSession` stands in for the promise-shaped session entry, `openSessionRuntime` */
import { Effect } from "effect";
import type { SessionGraph, SessionHandle } from "../src/runtime/handle.ts";
import type { SessionRuntime } from "../src/runtime/session.ts";
import { EMPTY_SKILL_SCAN, type SkillsSource } from "../src/domain/skills.ts";
import { scanSkills, type SkillRoots } from "../src/extension/skills-host.ts";
import {
  SessionSeamsLayer,
  openSessionRuntime,
  type GraphOverlay,
  type SeamDoubles,
  type SessionConfig,
} from "../src/layers.ts";

/**
 * A fixture's overrides: the session config plus the named seam doubles. A
 * fixture may pass skill roots and let the test scanner build the source, which
 * keeps reload tests on the same host path production uses.
 */
export type TestSessionDeps = Omit<SessionConfig, "skills"> &
  Omit<SeamDoubles, "skills"> & {
    readonly skills?: SkillsSource | SkillRoots | undefined;
  };

const isSkillRoots = (value: SkillsSource | SkillRoots): value is SkillRoots =>
  "skillPaths" in value;

/** A fixture's session: every runtime field, the handle, and the handle's close. */
export type TestSession = SessionRuntime & {
  readonly handle: SessionHandle;
  readonly close: () => Promise<void>;
};

/** Runs one converted read inside a fixture session's graph: the crossing the read path needs. */
export const runIn = <A, E>(
  session: TestSession,
  effect: Effect.Effect<A, E, SessionGraph>,
): Promise<A> => Effect.runPromise(session.handle.run(effect));

/**
 * One session for a fixture: the config half goes to the graph, the doubles
 * replace their seam in the production layer, and the returned object closes
 * through the handle.
 */
export const openTestSession = async (
  deps: TestSessionDeps,
  // The production workflow layer and harness binding unless a test overlays one.
  overlay?: GraphOverlay,
): Promise<TestSession> => {
  const { storage, now, timers, log, skills, mcp, ...config } = deps;
  const skillSource: SkillsSource =
    skills === undefined
      ? EMPTY_SKILL_SCAN
      : isSkillRoots(skills)
        ? () => scanSkills(skills)
        : skills;
  const withSkills = { ...config, skills: skillSource };
  const handle: SessionHandle = await openSessionRuntime(
    withSkills,
    undefined,
    SessionSeamsLayer(withSkills, { storage, now, timers, log, skills: skillSource, mcp }),
    overlay,
  );
  return Object.assign(handle.runtime, { handle, close: () => handle.close() });
};
