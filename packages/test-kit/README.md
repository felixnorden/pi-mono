# @ftrdotdev/pi-test-kit

Private, unpublished support code for the property tests in this workspace. The
package is never published: it has no `files` list and no `publishConfig`, and
the changeset `fixed` group does not name it.

The kit holds two things: the run policy every property passes explicitly, and
the subsumption checklist that decides when an example case may be deleted.

## Run and seed policy

- `PROPERTY_RUNS = 50` is used at every property call site. Each property passes
  it explicitly: `it.prop(name, arbs, fn, { arbitrary: { runs: PROPERTY_RUNS } })`.
  No options object, no environment variable, no per-file default, no pinned seed.
- A failure reports the run and shrink counts plus a replay token that
  reproduces the exact case. Reproduce from the token, not from a seed constant.
- `FALLBACK_RUNS = 25` is the only permitted override. It is pre-authorized once
  per package when the measured suite time exceeds the budget, and the reason is
  recorded. No property ships below 25 runs.
- Constraints live in the generator. A filter is admitted only with an
  acceptance floor of one half; exhaustion is a failure, never a silent pass.
- Generators are built once at module scope, so the evaluation loop only draws
  values.

## Subsumption checklist

An example may be deleted only when **both** hold:

1. One named property's law fails if the behaviour that example pins breaks.
2. The example's payload lies inside that property's generator domain, including its boundary canaries.

Never qualifies: a specific incident payload; an exact glyph, pixel or default value; a schema or serialization contract; a deliberate domain rule. "The property is broader" is not sufficient. A property that cannot be made to fail once cannot licence anything.

## Combinators

`textFrom(alphabet, { minLength, maxLength })` is the only shared combinator. It
was admitted when the second package needed the same rejection-free text
builder: generation draws alphabet indices, so it never rejects and never
exhausts. An alphabet lists graphemes, not code points, so a package that treats
a ZWJ sequence or an emoji-plus-selector as one unit lists that unit as one
entry. Anything else a package needs stays a Schema refinement or a
package-local generator.
