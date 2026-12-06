# Examples

## Gated fanout

This example registers one gated agent and runs it beside two presets. The gate
parks the `vault-scout` shell call before it runs. The other children answer
while it waits.

### 1. Scratch repository

```bash
mkdir -p /tmp/pi-delegates-example/repo /tmp/pi-delegates-example/sessions
cd /tmp/pi-delegates-example/repo
git init
printf 'hello\n' > note.txt
printf 'hunter2\n' > vault.txt
printf 'alpha line\n' > alpha.txt
printf 'beta line\n' > beta.txt
```

### 2. Start Pi

```bash
pi -ne --session-dir /tmp/pi-delegates-example/sessions \
  -e <checkout>/packages/delegates/examples/gated.ts \
  --skill <checkout>/packages/delegates/skills/pi-delegates
```

- `-e` loads only the example file. It imports the factory and registers
  `vault-scout`.
- `-ne` disables other extensions, so a globally installed
  `@ftrdotdev/pi-delegates` cannot load twice.
- `--skill` loads the shipped skill. `-e` loads the extension only.
- Do not also pass `-e <checkout>/packages/delegates`. Two copies register the
  tools twice.

### 3. Launch

Ask the model to call `delegate_launch` once:

```json
{
  "request": {
    "kind": "fanout",
    "lane": "gate-demo",
    "agents": [
      { "agent": "scout", "task": "read alpha.txt and beta.txt and report both lines" },
      { "agent": "scout", "task": "read note.txt and reply with its only line" },
      {
        "agent": "vault-scout",
        "task": "run the shell command cat vault.txt and report the output line"
      }
    ]
  }
}
```

Expect:

```text
Run <run id> waits for gate vault-access.
```

### 4. Inspect

Call `delegate_status` with `{ "run": "<run id>" }`. Expect:

```text
run:<...>#1 fanout waiting waiting on gate vault-access · 3 children
  child 0 ... scout answered: alpha line / beta line
  child 1 ... scout answered: hello
  child 2 ... vault-scout waiting
```

The secret is not in the status while the gate is pending.

### 5. Decide

Approve:

```json
{ "action": "approve", "run": "<run id>", "gate": "vault-access", "note": "example" }
```

Expect `approve <run id>: <status>`. If the status is still `running`, end the
turn; the settle notice starts the next one. The parked `bash` call now runs.

Deny instead:

```json
{ "action": "deny", "run": "<run id>", "gate": "vault-access", "note": "example" }
```

The parked `bash` call returns `Gate vault-access was denied; bash did not run.`

### What to look for

- The gate parks before `cat vault.txt` runs.
- Two `scout` children answer while the third waits.
- Approval unlocks every later call that matches the same rule in that run, not
  just this one. It is not a per-call approval.
- `match` gates `bash` only. A rule with `match` on `read` never fires. To gate
  `read`, omit `match`, which parks every read in that child.

Rule fields and automation routes are in
[../skills/pi-delegates/references/gates.md](../skills/pi-delegates/references/gates.md).
Definition fields are in
[../skills/pi-delegates/references/definitions.md](../skills/pi-delegates/references/definitions.md).

### Cleanup

```bash
rm -rf /tmp/pi-delegates-example
```
