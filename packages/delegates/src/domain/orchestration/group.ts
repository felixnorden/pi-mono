/* oxlint-disable effecttsgo/node-builtin-import -- a group mints its own ids synchronously, before any Effect runtime exists */
import { randomUUID } from "node:crypto";
import { Array as EffectArray, Context, Effect, Layer, Result } from "effect";
import { ControlPlane } from "../../control/plane.ts";
import {
  isTerminalMemberStatus,
  type GroupMemberRow,
  type GroupMemberStatus,
  type GroupPolicy,
  type GroupRow,
} from "../../control/schema.ts";
import { AdmissionRefused, AdmissionService } from "../../runtime/admission-service.ts";
import { ClockService } from "../../runtime/clock.ts";
import { RunRouter } from "../../runtime/router.ts";
import type { Execution } from "../failure.ts";
import { available } from "./admission.ts";
import type { HostDefaults } from "./launch.ts";
import { reviewRecord, reviewRow } from "./review.ts";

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
  }
>()("@ftrdotdev/pi-delegates/domain/orchestration/group/GroupCoordinator") {
  static layer(options: {
    /** The host model a member inherits when its definition names none. */
    readonly host: () => HostDefaults;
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

        /** The group and run row a group writes, together: one status, read by two tables. */
        const persist = Effect.fnUntraced(function* (group: GroupRow) {
          yield* plane.upsertGroup(group);
          yield* plane.upsertRun({
            runId: group.runId,
            lane: group.lane,
            definition: group.mode,
            mode: group.mode,
            status: group.status === "open" ? "running" : group.status,
            feedCursor: 0,
            appliedControl: 0,
            createdAt: group.openedAt,
            updatedAt: now(),
            ...(group.status === "open" ? {} : { terminalAt: group.terminalAt ?? now() }),
            ...(group.answer === undefined ? {} : { answer: group.answer }),
            ...(group.diagnostic === undefined ? {} : { diagnostic: group.diagnostic }),
          });
        }, Effect.orDie);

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

        /** The terminal rollup: a fanout counts its answers, a review aggregates its rows. */
        const rollup = Effect.fnUntraced(function* (
          group: GroupRow,
          members: readonly GroupMemberRow[],
        ) {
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
          yield* persist(group);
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

        return GroupCoordinator.of({ open });
      }),
    );
  }

  /** A coordinator double for a caller's test: the three answers are the subject. */
  static layerTest(handler: GroupCoordinator["Service"]): Layer.Layer<GroupCoordinator> {
    return Layer.succeed(GroupCoordinator, handler);
  }
}
