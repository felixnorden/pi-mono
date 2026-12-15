/* oxlint-disable effecttsgo/node-builtin-import -- a group mints its own ids synchronously, before any Effect runtime exists */
import { randomUUID } from "node:crypto";
import { Array as EffectArray, Context, Effect, Layer, Match, Option, Result } from "effect";
import { ControlPlane } from "../../control/plane.ts";
import {
  isTerminalMemberStatus,
  type GroupMemberRow,
  type GroupMemberStatus,
  type GroupPolicy,
  type GroupRow,
  type RunRow,
} from "../../control/schema.ts";
import { AdmissionRefused, AdmissionService } from "../../runtime/admission-service.ts";
import { ClockService } from "../../runtime/clock.ts";
import { RunRouter } from "../../runtime/router.ts";
import type { Execution } from "../failure.ts";
import { available } from "./admission.ts";
import type { HostDefaults } from "./launch.ts";
import { reviewRecord, reviewRow } from "./review.ts";
import { encodeGroupAccessPolicy } from "./group-policy.ts";
import type { ResolvedPolicy } from "../../transport/contract.ts";

/**
 * A group as a collection of independent children. It holds no process and no
 * store: every decision is read from the plane's rows, so a restarted
 * supervisor re-derives a group instead of remembering one.
 */

/** One child a group asks for, in the order the request named it. */
export interface GroupMemberInput {
  readonly agent: string;
  readonly task: string;
  readonly maxTurns?: number | undefined;
}

/** What opens a group: the launch kind, its lane and policy, and its members. */
export interface GroupOpenInput {
  /** `fanout` or `review`; the group's run row carries it as its definition and mode. */
  readonly mode: "fanout" | "review";
  readonly lane: string;
  readonly policy: GroupPolicy;
  readonly execution?: Execution | undefined;
  readonly members: readonly GroupMemberInput[];
}

/** Why a member was not claimed, as a value: `admission` means capacity, the rest is permanent. */
interface MemberRefusal {
  readonly code: string;
  readonly detail: string;
}

export class GroupCoordinator extends Context.Service<
  GroupCoordinator,
  {
    /** Write the group and its members, then admit them in order while there is room. */
    readonly open: (input: GroupOpenInput) => Effect.Effect<GroupRow>;
    /** Fold one member's settle: fail fast, roll the group up, or admit the next member. */
    readonly react: (input: { readonly runId: string }) => Effect.Effect<Option.Option<GroupRow>>;
    /** Re-read the rows after a restart and claim only what they still say is owed. */
    readonly resume: (groupId: string) => Effect.Effect<Option.Option<GroupRow>>;
  }
>()("@ftrdotdev/pi-delegates/domain/orchestration/group/GroupCoordinator") {
  static layer(options: {
    /** The host model a member inherits when its definition names none. */
    readonly host: () => HostDefaults;
    /** The access policy a new group records for its members (D25). */
    readonly policy: ResolvedPolicy;
  }): Layer.Layer<
    GroupCoordinator,
    never,
    ControlPlane | RunRouter | AdmissionService | ClockService
  > {
    return Layer.effect(
      GroupCoordinator,
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const router = yield* RunRouter;
        const admission = yield* AdmissionService;
        const now = yield* ClockService;

        /** The group, its run row and its opening access policy, together: one status, read by two tables. */
        const persist = Effect.fnUntraced(function* (
          group: GroupRow,
          execution?: Execution,
          accessPolicy?: ResolvedPolicy,
        ) {
          const run: RunRow = {
            runId: group.runId,
            lane: group.lane,
            definition: group.mode,
            mode: group.mode,
            ...(execution === undefined ? {} : { execution }),
            status: group.status === "open" ? "running" : group.status,
            feedCursor: 0,
            appliedControl: 0,
            createdAt: group.openedAt,
            updatedAt: now(),
            ...(group.status === "open" ? {} : { terminalAt: group.terminalAt ?? now() }),
            ...(group.answer === undefined ? {} : { answer: group.answer }),
            ...(group.diagnostic === undefined ? {} : { diagnostic: group.diagnostic }),
          };
          yield* plane
            .transaction((tx) =>
              Effect.gen(function* () {
                yield* tx.upsertGroup(group);
                yield* tx.upsertRun(run);
                if (accessPolicy !== undefined) {
                  yield* tx.upsertPlan(
                    group.runId,
                    encodeGroupAccessPolicy(accessPolicy),
                    group.openedAt,
                  );
                }
              }),
            )
            .pipe(Effect.orDie);
        });

        /**
         * The room a lane has now. A full lane's refusal names why and when to
         * re-check; the coordinator never asks a child or a store.
         */
        const roomFor = (lane: string): Effect.Effect<Result.Result<number, AdmissionRefused>> =>
          Effect.gen(function* () {
            const room = yield* admission.counts(lane);
            const caps = admission.caps();
            const free = available(
              caps.laneCap,
              room.laneLive,
              caps.sessionCeiling,
              room.sessionLive,
            );
            if (free > 0) return Result.succeed(free);
            const refused = yield* admission.check(lane);
            return Result.isFailure(refused)
              ? Result.fail(refused.failure)
              : Result.fail(
                  AdmissionRefused.make({
                    message: `Lane "${lane}" is at its capacity.`,
                    retryAt: now() + caps.pollMs,
                  }),
                );
          });

        /** One member's claim; a refusal is written to the row and returned, never thrown. */
        const claimMember = Effect.fnUntraced(function* (
          group: GroupRow,
          member: GroupMemberRow,
        ): Effect.fn.Return<Result.Result<GroupMemberRow, MemberRefusal>> {
          // The row is the truth: a member another reaction already claimed is never claimed twice.
          const members = yield* plane.membersOf(group.groupId).pipe(Effect.orDie);
          const fresh = EffectArray.findFirst(members, (row) => row.position === member.position);
          if (
            Option.isNone(fresh) ||
            fresh.value.status !== "queued" ||
            fresh.value.childRunId !== undefined
          ) {
            return Result.fail({
              code: "claimed",
              detail: `member ${member.position} is ${Option.match(fresh, { onNone: () => "gone", onSome: (row) => row.status })}`,
            });
          }
          const room = yield* roomFor(group.lane);
          if (Result.isFailure(room)) {
            const queued: GroupMemberRow = {
              ...member,
              status: "queued",
              diagnostic: room.failure.message,
            };
            yield* plane.upsertGroupMember(queued).pipe(Effect.orDie);
            return Result.fail({ code: "admission", detail: room.failure.message });
          }
          const claimed = yield* router.claim(
            {
              kind: "single",
              agent: member.agent,
              task: member.task,
              ...(member.maxTurns === undefined ? {} : { maxTurns: member.maxTurns }),
            },
            options.host(),
            { parentRunId: group.runId, lane: group.lane },
          );
          if (Result.isFailure(claimed)) {
            // Capacity is the one refusal that clears itself; the rest never will.
            const status: GroupMemberStatus =
              claimed.failure.code === "admission" ? "queued" : "failed";
            yield* plane
              .upsertGroupMember({ ...member, status, diagnostic: claimed.failure.detail })
              .pipe(Effect.orDie);
            return Result.fail({ code: claimed.failure.code, detail: claimed.failure.detail });
          }
          const row: GroupMemberRow = {
            ...member,
            childRunId: claimed.success.runId,
            status: "claimed",
          };
          yield* plane.upsertGroupMember(row).pipe(Effect.orDie);
          return Result.succeed(row);
        });

        /**
         * The terminal rollup: a fanout counts its answers, a review aggregates its
         * rows, and one failed member fails the group and names it.
         */
        const rollup = Effect.fnUntraced(function* (
          group: GroupRow,
          members: readonly GroupMemberRow[],
        ) {
          const failed = EffectArray.findFirst(members, (member) => member.status === "failed");
          if (Option.isSome(failed)) {
            const terminal: GroupRow = {
              ...group,
              status: "failed",
              diagnostic: `child ${failed.value.position} failed`,
              terminalAt: now(),
            };
            yield* persist(terminal);
            return terminal;
          }
          const answered = EffectArray.filter(
            members,
            (member) => member.status === "answered",
          ).length;
          const answer =
            group.mode === "review"
              ? reviewRecord(
                  group.runId,
                  EffectArray.map(members, (member) =>
                    reviewRow({
                      child: member.position - 1,
                      runId: member.childRunId ?? `child-${member.position}`,
                      answer: member.status === "answered" ? (member.answer ?? null) : null,
                      ...(member.status === "failed"
                        ? { failure: member.diagnostic ?? "no answer" }
                        : {}),
                    }),
                  ),
                ).aggregate
              : `${answered} ${answered === 1 ? "child" : "children"} answered`;
          const terminal: GroupRow = { ...group, status: "answered", answer, terminalAt: now() };
          yield* persist(terminal);
          return terminal;
        });

        /** Fail fast: stop every member left to reach, then write the group failed. */
        const fail = Effect.fnUntraced(function* (
          group: GroupRow,
          failed: GroupMemberRow,
          members: readonly GroupMemberRow[],
        ) {
          for (const other of members) {
            if (other.position === failed.position) continue;
            if (other.childRunId === undefined || isTerminalMemberStatus(other.status)) continue;
            // A member already gone refuses as a value; the group never waits on it.
            yield* router.act(other.childRunId, { kind: "stop" });
          }
          const terminal: GroupRow = {
            ...group,
            status: "failed",
            diagnostic: `child ${failed.position} failed`,
            terminalAt: now(),
          };
          yield* persist(terminal);
          return terminal;
        });

        const groupForRun = (run: RunRow): Effect.Effect<Option.Option<GroupRow>> =>
          run.parentRunId === undefined
            ? Effect.succeedNone
            : plane.groupByRun(run.parentRunId).pipe(Effect.orDie);

        /** Adopt every member the plane's run rows can still speak for. */
        const adopt = Effect.fnUntraced(function* (groupId: string) {
          const members = yield* plane.membersOf(groupId);
          for (const member of members) {
            if (member.childRunId === undefined) continue;
            const run = yield* plane.run(member.childRunId);
            if (Option.isNone(run)) continue;
            if (run.value.status === member.status) continue;
            yield* plane.upsertGroupMember({
              ...member,
              status: run.value.status,
              ...(run.value.answer === undefined ? {} : { answer: run.value.answer }),
              ...(run.value.diagnostic === undefined ? {} : { diagnostic: run.value.diagnostic }),
            });
          }
        }, Effect.orDie);

        const readGroup = (groupId: string, fallback: GroupRow): Effect.Effect<GroupRow> =>
          plane.groupOf(groupId).pipe(
            Effect.orDie,
            Effect.map((row) => Option.getOrElse(row, () => fallback)),
          );

        const open = Effect.fn("GroupCoordinator.open")(function* (input: GroupOpenInput) {
          const group: GroupRow = {
            groupId: randomUUID(),
            runId: randomUUID(),
            mode: input.mode,
            lane: input.lane,
            policy: input.policy,
            status: "open",
            openedAt: now(),
          };
          yield* persist(group, input.execution, options.policy);
          for (const [index, member] of input.members.entries()) {
            yield* plane
              .upsertGroupMember({
                groupId: group.groupId,
                position: index + 1,
                agent: member.agent,
                task: member.task,
                ...(member.maxTurns === undefined ? {} : { maxTurns: member.maxTurns }),
                status: "queued",
              })
              .pipe(Effect.orDie);
          }
          // The first member without room and every later one keep the refusal's reason.
          let reason: string | undefined;
          for (const member of yield* plane.membersOf(group.groupId).pipe(Effect.orDie)) {
            if (reason !== undefined) {
              yield* plane
                .upsertGroupMember({ ...member, status: "queued", diagnostic: reason })
                .pipe(Effect.orDie);
              continue;
            }
            const admitted = yield* claimMember(group, member);
            if (Result.isFailure(admitted) && admitted.failure.code === "admission") {
              reason = admitted.failure.detail;
            }
          }
          // Every member refused permanently: nothing is owed, so the group closes now.
          const members = yield* plane.membersOf(group.groupId).pipe(Effect.orDie);
          if (EffectArray.every(members, (member) => isTerminalMemberStatus(member.status))) {
            return yield* rollup(group, members);
          }
          return group;
        });

        const react = Effect.fn("GroupCoordinator.react")(function* (input: {
          readonly runId: string;
        }) {
          const run = yield* plane.run(input.runId).pipe(Effect.orDie);
          if (Option.isNone(run)) return Option.none<GroupRow>();
          const found = yield* groupForRun(run.value);
          if (Option.isNone(found)) return Option.none<GroupRow>();
          const group = found.value;
          const members = yield* plane.membersOf(group.groupId).pipe(Effect.orDie);
          const settled = EffectArray.findFirst(
            members,
            (member) => member.childRunId === input.runId,
          );
          if (Option.isNone(settled)) return Option.none<GroupRow>();
          const member: GroupMemberRow = {
            ...settled.value,
            status: run.value.status,
            ...(run.value.answer === undefined ? {} : { answer: run.value.answer }),
            ...(run.value.diagnostic === undefined ? {} : { diagnostic: run.value.diagnostic }),
          };
          yield* plane.upsertGroupMember(member).pipe(Effect.orDie);
          const current = EffectArray.map(members, (entry) =>
            entry.position === member.position ? member : entry,
          );
          // A settled member on a decided group changes no row: the group is terminal once.
          if (group.status !== "open") return Option.some(group);

          const failFast = Match.value(group.policy).pipe(
            Match.when("failFast", () => true),
            Match.when("allSettled", () => false),
            Match.exhaustive,
          );
          if (failFast && run.value.status === "failed") {
            const failed = yield* fail(group, member, current);
            return Option.some(failed);
          }
          if (EffectArray.every(current, (entry) => isTerminalMemberStatus(entry.status))) {
            const terminal = yield* rollup(group, current);
            return Option.some(terminal);
          }
          const queued = EffectArray.findFirst(current, (entry) => entry.status === "queued");
          if (Option.isSome(queued)) yield* claimMember(group, queued.value);
          const latest = yield* readGroup(group.groupId, group);
          return Option.some(latest);
        });

        const resume = Effect.fn("GroupCoordinator.resume")(function* (groupId: string) {
          const found = yield* plane.groupOf(groupId).pipe(Effect.orDie);
          if (Option.isNone(found)) return Option.none<GroupRow>();
          const group = found.value;
          yield* adopt(groupId);
          if (group.status !== "open") {
            const decided = yield* readGroup(groupId, group);
            return Option.some(decided);
          }

          // Claim only what the rows say is owed: a queued member with no child never ran.
          const owed = yield* plane.membersOf(groupId).pipe(Effect.orDie);
          for (const member of owed) {
            if (member.status !== "queued" || member.childRunId !== undefined) continue;
            const admitted = yield* claimMember(group, member);
            // Capacity is the one refusal that clears itself: the next member may still fit.
            if (Result.isFailure(admitted) && admitted.failure.code !== "admission") break;
          }
          const members = yield* plane.membersOf(groupId).pipe(Effect.orDie);
          if (EffectArray.every(members, (member) => isTerminalMemberStatus(member.status))) {
            const terminal = yield* rollup(group, members);
            return Option.some(terminal);
          }
          const latest = yield* readGroup(groupId, group);
          return Option.some(latest);
        });

        return GroupCoordinator.of({ open, react, resume });
      }),
    );
  }

  /** A coordinator double for a caller's test: the three answers are the subject. */
  static layerTest(handler: GroupCoordinator["Service"]): Layer.Layer<GroupCoordinator> {
    return Layer.succeed(GroupCoordinator, handler);
  }
}
