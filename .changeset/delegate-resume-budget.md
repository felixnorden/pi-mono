---
"@ftrdotdev/pi-delegates": patch
---

Resume a failed or stopped run with a larger `maxTurns`. The budget now reaches the reused
child conversation's agent document, so a run that failed `turn_limit` continues on the
same conversation with fresh rounds instead of repeating finished work. The rule is
raise-only, a run at the ceiling is refused because no larger value exists, and a group
resume refuses a budget. A resume without a budget is unchanged. The failed launch answer
names the budget and points at resume with `delegate_control`, and the skill, control and
launch references document the override, the ceiling, the group limit and the answer form.
