/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- this plugin imports no Effect module, so the Effect-native form is unavailable */
/**
 * Local Oxlint rules for the Effect conventions in `docs/effect-conventions.md`.
 *
 * The shared `@effect/tsgo` presets cover most of that file: `effect-fn-opportunity`
 * catches a reusable function that returns `Effect.gen` where `Effect.fn` is
 * due, and `type-union-to-schema-union` suggests a schema where a union of
 * literals is modelled as a type. The rules here cover the conventions the
 * presets leave to review:
 *
 * - `no-ok-union`: an `{ ok: true } | { ok: false }` union is `Result`, whether it
 *   is a type alias or written inline. Error.
 * - `layer-naming`: a layer's static name is `layer`, `layerTest`, or a plain
 *   source name (`adopt`, `layerFrom`), never a variant word such as
 *   `testLayer`. Warning.
 * - `no-deep-effect-import`: import a stable Effect module from the `effect`
 *   root, not from `effect/Result` and its neighbours. Warning.
 * - `union-constructor`: an exported union of `kind` arms has a same-file
 *   constructor object named after the type (`WidgetRow` needs `WIDGET_ROW`).
 *   Warning.
 * - `match-over-switch`: a switch that returns a value from every case of a
 *   tagged union is a `Match` with `Match.exhaustive`, so a new variant fails
 *   the typecheck. Warning, in a file that imports Effect.
 * - `by-index-read`: a `…ByIndex` array is parallel to the walk that built it,
 *   so a direct read (and any `?? ` default on it) hides the invariant; the read
 *   is `at(values, index)`. Warning.
 *
 * The rules are structural, so they hold without a type checker. The one
 * convention they cannot decide is "`Option` only where the caller branches":
 * that needs inferred types, so it stays a review rule.
 */

interface Identifier {
  readonly type: "Identifier";
  readonly name: string;
}

interface TypeAnnotation {
  readonly type: string;
  readonly literal?: { readonly value: unknown } | undefined;
  readonly types?: readonly UnionMember[] | undefined;
  readonly members?: readonly TypeMember[] | undefined;
}

interface PropertySignature {
  readonly type: "TSPropertySignature";
  readonly key: Identifier;
  readonly typeAnnotation?: { readonly typeAnnotation: TypeAnnotation } | undefined;
}

type TypeMember = PropertySignature | TypeAnnotation;
type UnionMember = TypeAnnotation;

interface RuleContext {
  readonly report: (descriptor: { readonly node: unknown; readonly message: string }) => void;
}

interface RuleModule {
  readonly meta: { readonly type: "problem"; readonly docs: { readonly description: string } };
  readonly create: (context: RuleContext) => Record<string, (node: any) => void>;
}

/** True when the member is a property signature with the given name. */
const isPropertyNamed = (member: TypeMember, name: string): member is PropertySignature =>
  member.type === "TSPropertySignature" && "key" in member && member.key.name === name;

/** The property signature inside a type's members, when it has that name. */
const propertyNamed = (
  members: readonly TypeMember[] | undefined,
  name: string,
): PropertySignature | undefined => (members ?? []).find((member) => isPropertyNamed(member, name));

/** True when the member is an `ok: true` or `ok: false` property. */
const isOkFlag = (member: TypeMember): boolean => {
  const signature = propertyNamed([member], "ok");
  if (signature === undefined) return false;
  const annotation = signature.typeAnnotation?.typeAnnotation;
  if (annotation?.type !== "TSLiteralType") return false;
  return annotation.literal?.value === true || annotation.literal?.value === false;
};

/** True when a union arm is an `ok` type literal. */
const isOkArm = (member: UnionMember): boolean =>
  member.type === "TSTypeLiteral" && (member.members ?? []).some(isOkFlag);

/** The `kind` literal of a union arm, when the arm declares one. */
const kindLiteral = (member: UnionMember): string | undefined => {
  if (member.type !== "TSTypeLiteral") return undefined;
  const signature = propertyNamed(member.members, "kind");
  const annotation = signature?.typeAnnotation?.typeAnnotation;
  if (annotation?.type !== "TSLiteralType") return undefined;
  const value = annotation.literal?.value;
  return typeof value === "string" ? value : undefined;
};

/** `SettleDecision` becomes `SETTLE_DECISION`, the constructor object's name. */
const constructorNameOf = (typeName: string): string =>
  typeName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toUpperCase();

const noOkUnionMessage =
  "An { ok: true } | { ok: false } union is Result: return " +
  "Result.Result<Value, Failure> and narrow with Result.isSuccess or Result.isFailure.";

/** True when every arm is an `ok` type literal, so the union is a `Result`. */
const isOkUnion = (union: UnionMember): boolean => {
  if (union.type !== "TSUnionType") return false;
  const arms = (union.types ?? []).filter((member) => member.type === "TSTypeLiteral");
  return arms.length >= 2 && arms.every(isOkArm);
};

const noOkUnion: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "An { ok: true } | { ok: false } union is Result: return Result.Result<Value, Failure> " +
        "and narrow with Result.isSuccess or Result.isFailure.",
    },
  },
  create: (context) => ({
    // An alias is reported at the alias, so the message names the declaration.
    // Any other union is reported where it is written: a return type, a
    // parameter, or a property.
    TSTypeAliasDeclaration: (node: any): void => {
      const annotation: UnionMember | undefined = node.typeAnnotation;
      if (annotation === undefined || !isOkUnion(annotation)) return;
      context.report({ node, message: noOkUnionMessage });
    },
    TSUnionType: (node: any): void => {
      if (node.parent?.type === "TSTypeAliasDeclaration") return;
      if (!isOkUnion(node)) return;
      context.report({ node, message: noOkUnionMessage });
    },
  }),
};

/** The class name a `superClass` expression ultimately calls a member of. */
const serviceTagOf = (superClass: any): string | undefined => {
  let node = superClass;
  while (node?.type === "CallExpression") node = node.callee;
  if (node?.type === "MemberExpression" && node.property?.type === "Identifier") {
    return node.property.name;
  }
  return undefined;
};

/**
 * Variant words that hide which of the three kinds a layer is. A source name
 * such as `adopt` or `layerFrom` names where the layer comes from, so it stays.
 */
const LAYER_VARIANT_PATTERNS = [
  // `Layer`, `layerImpl`: a capitalised or abbreviated variant.
  /^Layer$|^layerImpl/,
  // `layerTest`, `layerTest2`, `layerMockWith`, but not `layerFrom`.
  /^layer(?:Test|Fake|Mock|Default|Prod|Live|Impl)/i,
  // `layerForTests`, but not `layerFormatter` or `layerForward`: the `For`
  // shape is a suffix, and those two are source names.
  /^layerFor[A-Z]/,
  // `testLayer`, `testLayer2`, `fakeLayer`, `makeLayer`.
  /^(?:test|fake|mock|default|prod|live|make|stub)Layer/i,
  // `withTestLayer`, `makeFakeLayer`.
  /(?:Test|Fake|Mock|Default|Prod|Live)Layer(?:[A-Z0-9]|$)/,
];

/** True when a static layer name is a variant of the three kinds. */
const isLayerVariant = (name: string): boolean =>
  name !== "layer" && name !== "layerTest" && LAYER_VARIANT_PATTERNS.some((p) => p.test(name));

const layerNaming: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Name a service layer `static readonly layer`, `static layer(args)`, " +
        "`static layerTest(args)`, or a plain source name. Never a variant such as " +
        "`testLayer`.",
    },
  },
  create: (context) => ({
    ClassDeclaration: (node: any): void => {
      if (node.superClass === undefined) return;
      if (serviceTagOf(node.superClass) !== "Service") return;
      const members = node.body?.body ?? [];
      for (const member of members) {
        if (member.static !== true) continue;
        const name: string | undefined = member.key?.name;
        if (name === undefined || !isLayerVariant(name)) continue;
        context.report({
          node: member,
          message:
            `A layer is named \`layer\`, \`layerTest(args)\` or a plain source name; ` +
            `\`${name}\` is not one of the three.`,
        });
      }
    },
  }),
};

/** Modules the barrel exports as a namespace, so a deep import means drift. */
const STABLE_EFFECT_MODULES = ["Result", "Option", "Effect", "Schema"];

const noDeepEffectImport: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Import Result, Option, Effect and Schema from the `effect` root as a " +
        "namespace, not from `effect/Result` and its neighbours.",
    },
  },
  create: (context) => ({
    ImportDeclaration: (node: any): void => {
      const specifier: unknown = node.source?.value;
      if (typeof specifier !== "string" || !specifier.startsWith("effect/")) return;
      const name = specifier.slice("effect/".length);
      if (!STABLE_EFFECT_MODULES.includes(name)) return;
      context.report({
        node,
        message:
          `Import ${name} from "effect" as a namespace: ` +
          `\`import { ${name} } from "effect"\`, then write \`${name}.${name}<…>\`.`,
      });
    },
  }),
};

/** Names of the same-file top-level `const` bindings. */
const topLevelConstNames = (program: any): readonly string[] => {
  const names: string[] = [];
  for (const statement of program.body ?? []) {
    const declaration =
      statement.type === "VariableDeclaration"
        ? statement
        : statement.type === "ExportNamedDeclaration"
          ? statement.declaration
          : undefined;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations ?? []) {
      if (declarator.id?.type === "Identifier") names.push(declarator.id.name);
    }
  }
  return names;
};

const unionConstructor: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "An exported union of `kind` arms declares one constructor object named after " +
        "the type, so each payload is built in one place.",
    },
  },
  create: (context) => {
    let constNames: readonly string[] = [];
    return {
      Program: (node: any): void => {
        constNames = topLevelConstNames(node);
      },
      TSTypeAliasDeclaration: (node: any): void => {
        if (node.parent?.type !== "ExportNamedDeclaration") return;
        const annotation: UnionMember | undefined = node.typeAnnotation;
        if (annotation?.type !== "TSUnionType") return;
        const arms = (annotation.types ?? []).filter((member) => member.type === "TSTypeLiteral");
        if (arms.length < 2 || !arms.every((arm) => kindLiteral(arm) !== undefined)) return;
        const expected = constructorNameOf(node.id?.name ?? "");
        if (expected === "" || constNames.includes(expected)) return;
        context.report({
          node,
          message:
            `Add \`const ${expected} = { … }\` beside \`${node.id?.name}\` and build every ` +
            `variant through it, so each payload shape lives in one place.`,
        });
      },
    };
  },
};

/** Discriminant fields whose complete branches belong in a `Match`. */
const TAGGED_FIELDS = ["kind", "_tag", "type", "status"];

/** True when the statement is a `return value`. */
const returnsValue = (statement: any): boolean =>
  statement?.type === "ReturnStatement" &&
  statement.argument !== null &&
  statement.argument !== undefined;

/** True when the case ends in a value return, with or without a block. */
const caseReturnsValue = (clause: any): boolean => {
  const consequent: readonly any[] = clause.consequent ?? [];
  const last = consequent[consequent.length - 1];
  if (last?.type === "BlockStatement") {
    const block: readonly any[] = last.body ?? [];
    return returnsValue(block[block.length - 1]);
  }
  return returnsValue(last);
};

/**
 * True when every case returns a value and no default arm claims the rest.
 * A side-effect dispatch returns `undefined` (`return;`), so it stays a switch.
 */
const isExhaustiveValueSwitch = (node: any): boolean => {
  const cases: readonly any[] = node.cases ?? [];
  if (cases.length < 2) return false;
  return cases.every((clause) => {
    const test = clause.test;
    if (test === null || test === undefined) return false;
    if (test.type !== "Literal" || typeof test.value !== "string") return false;
    return caseReturnsValue(clause);
  });
};

/** True when the file imports Effect, so `Match` is available to it. */
const importsEffect = (program: any): boolean =>
  (program.body ?? []).some(
    (statement: any) =>
      statement.type === "ImportDeclaration" &&
      typeof statement.source?.value === "string" &&
      (statement.source.value === "effect" || statement.source.value.startsWith("effect/")),
  );

const matchOverSwitch: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Branch on a closed union with Match and Match.exhaustive, so a new variant fails the " +
        "typecheck. A pure module without Effect keeps switch.",
    },
  },
  create: (context) => {
    let effectFile = false;
    return {
      Program: (node: any): void => {
        effectFile = importsEffect(node);
      },
      SwitchStatement: (node: any): void => {
        if (!effectFile) return;
        const target = node.discriminant;
        if (target?.type !== "MemberExpression" || target.computed === true) return;
        const field: string | undefined =
          target.property?.type === "Identifier" ? target.property.name : undefined;
        if (field === undefined || !TAGGED_FIELDS.includes(field)) return;
        if (!isExhaustiveValueSwitch(node)) return;
        context.report({
          node,
          message:
            `Branch on \`${field}\` with Match: \`Match.value(x).pipe(` +
            `Match.discriminators("${field}")({ … }), Match.exhaustive)\`. ` +
            "Then a new variant fails the typecheck instead of returning undefined.",
        });
      },
    };
  },
};

/** True when the name is a parallel array's: `byIndex` or `…ByIndex`. */
const isByIndexName = (name: string | undefined): boolean =>
  name !== undefined && (name === "byIndex" || name.endsWith("ByIndex"));

/**
 * True when the object is a parallel array the walk built: it is named for the
 * name it carries, `…ByIndex`, or it is a `byIndex` field of one.
 */
const isByIndexArray = (node: any): boolean => {
  if (node?.type === "Identifier") return isByIndexName(node.name);
  if (node?.type === "MemberExpression" && node.property?.type === "Identifier") {
    return isByIndexName(node.property.name);
  }
  return false;
};

/** True when the member expression is the target of a write, not a read. */
const isWriteTarget = (node: any): boolean =>
  (node.parent?.type === "AssignmentExpression" && node.parent.left === node) ||
  (node.parent?.type === "UpdateExpression" && node.parent.argument === node);

const byIndexRead: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "A `…ByIndex` array is parallel to the walk that built it: read it with `at(values, index)`, " +
        "not with a direct read whose `?? ` default hides a broken invariant.",
    },
  },
  create: (context) => ({
    MemberExpression: (node: any): void => {
      if (node.computed !== true) return;
      if (!isByIndexArray(node.object)) return;
      if (isWriteTarget(node)) return;
      context.report({
        node,
        message:
          "A `…ByIndex` array is parallel to the walk that built it: read it with " +
          "`at(values, index)`, which throws on a broken invariant. A direct read types as " +
          "possibly missing, and a `?? ` default hides that.",
      });
    },
  }),
};

export default {
  meta: { name: "effect-conventions" },
  rules: {
    "no-ok-union": noOkUnion,
    "layer-naming": layerNaming,
    "no-deep-effect-import": noDeepEffectImport,
    "union-constructor": unionConstructor,
    "match-over-switch": matchOverSwitch,
    "by-index-read": byIndexRead,
  },
};
