---
name: tracker-workflow
description: "Plan work with the tracker. This skill explains how groups, compaction and item state fit together. Use before creating items for a multi-step task."
---

# Tracker workflow

Plan a body of work with the tracker.

## The five actions

1. Make one `items` entry per deliverable, with a `title` and a `description`.
2. Set `groups` only on items that must finish together.
3. Give each item the `refs` it must read and the `produces` it will write.
4. Write the first `description` paragraph to survive a compaction, under about 400
   characters.
5. Set `next` to the item you work on now, with `update_items` and `list_id`.

One plan, as two calls:

```
add_items list_id=1 items=[
  {title: "Write the design", produces: [{path: ".qrspi/designs/toggle.md"}]},
  {title: "Ship the toggle", refs: [{kind: "path", path: ".qrspi/designs/toggle.md"}]}
]
update_items list_id=1 items=[{item_id: "Work:2", groups: ["Work:1"]}] next="Work:2"
```

`refs` and `produces` take objects, not bare paths. `groups` takes item ids. The
example shows one shape per field. The tool description is the only statement of
the full item object.

## Why each action matters

`strict` refuses work outside the active group. A compaction waits for the whole
group, so context stays until every member is done. Put only items that must finish
together in one group. Finish each member as soon as it is done. A group that never
finishes stops compaction.

A compaction can happen only after an item in the active list completes. It waits
until that item's group has nothing open. Until then the work stays in context.
The check runs at the end of the turn that completed the item, so the run does
not have to end first.

A compaction leaves a summary. Titles and descriptions survive a compaction, and the
conversation does not. The first paragraph of a description is what you keep. Put
the detail the next run needs in that paragraph, under about 400 characters. Read
longer detail from the files the item names.

`refs` and `produces` are why a summary is safe to take. They name what the work read
and what it wrote. References and products keep the record after a compaction.

## Recording planning work

A plan, a design or an outline is a product of the item that writes it. A product
that does not exist yet stops the compaction. That covers `.qrspi/plans/`,
`.qrspi/designs/` and `.qrspi/outlines/`, so the plan stays readable while you
write it.

## Where the mechanics live

The package README at the package root has the setting keys, thresholds and
classifier caps, under Smart compaction. This file does not repeat them.
