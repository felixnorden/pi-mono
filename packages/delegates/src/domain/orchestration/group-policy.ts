import { Option, Result, Schema } from "effect";
import { ResolvedPolicy } from "../../transport/contract.ts";

/**
 * The access-policy record a group run keeps in its plan row. A group has no
 * launch plan of its own, so this record is what a queued member inherits after
 * a supervisor restart or a config edit (D25).
 */
export const GroupAccessPolicyRecord = Schema.Struct({
  kind: Schema.Literal("group_access_policy"),
  policy: ResolvedPolicy,
});

const GroupAccessPolicyJson = Schema.fromJsonString(GroupAccessPolicyRecord);

export const encodeGroupAccessPolicy = (policy: ResolvedPolicy): string =>
  Result.getOrThrow(
    Schema.encodeResult(GroupAccessPolicyJson)({ kind: "group_access_policy", policy }),
  );

export const decodeGroupAccessPolicy = (stored: string): Option.Option<ResolvedPolicy> =>
  Option.map(Schema.decodeOption(GroupAccessPolicyJson)(stored), (record) => record.policy);
