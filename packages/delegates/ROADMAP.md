# pi-delegates roadmap

The first release ships durable delegation: three in-session tools, one prompt
section, `/delegates`, single launch, fanout, control, gates and review. Each
section below names deferred work and why it waits.

## Durability and hosts

- **Store retention and cleanup.** Stores live beside the session file and are
  never pruned. A later changeset adds a retention command.
- **Store migration between package versions.** Durable task and document
  migrations are supported today. A store migration between pi-delegates
  versions is not.
- **A second writer.** One Pi process owns a store. Read-only open is
  supported. Multi-process writing, leases and store takeover wait for a
  durable coordination primitive.
- **Progress without an open Pi process.** Closing Pi pauses delegated work.
  A daemon needs the cooperation of the session file, which Pi owns.

## Work items and authorization

- **Gate revocation after launch.** A committed toolkit cannot change. Removing
  a gate later is not supported, because the child's conversation already runs
  with the old rules.
- **Spend enforcement.** The package reports no spend. Budgets, goal limits and
  cron launches are not enforced.
- **A live approval dialog.** Gates are committed records and parked calls.
  They are not interactive prompts inside a running delegate.

## Surfaces and observability

- **The CLI.** `pi-delegates runs|lanes|gates|reviews|spend|diagnostics` would
  open a store read-only, aggregate sessions and reject writes.
- **The panel.** A read-only local page over the same view model, refreshed on
  an interval.
- **A live inspector.** Transcript paging and per-turn evidence are not in the
  first release.

## Agent definitions and toolkits

- **Delegated-agent skills toolkit.** Version 1 has no toolkit skills
  catalogue, no `skills` extension and no `skills` field on a definition. The
  package's own Pi skill is separate. The toolkit arrives with a version 2
  document.
- **Scripted workflows.** `codemode: "runs"` and the nested `runs` namespace
  wait for the workflow slice.
- **MCP servers.** Host-connected MCP tools are not proxied. The package's own
  MCP extension is a later slice.
- **Declarative definition files.** Definitions are exported objects passed to
  the factory. Version 1 has no definition file format and no reload command.
- **Loading Pi extension files per agent.** Agents select installed durable
  extensions by name. The package does not use jiti or package-manifest
  discovery.

## Isolation and execution

- **Worktrees per child.** Every child in a run shares one working directory.
  The package records no lane merge evidence.
- **Multi-repo runs.** A run uses one repository. Runs across several
  repositories are not supported.
- **Nested delegation.** `delegates-control` is not installed in the first
  release, so a definition that names it fails as an unresolved name.
