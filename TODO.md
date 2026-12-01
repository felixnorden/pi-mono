# TODO

- [] UI components in effect (or at least Result-based) logic
- [x] Refactor the main TUI package to be more effectful
- [x] Docs for how to use TUI library components etc
- [] Docs for components
- [x] Images for extensions
- [] Conditional loading of skills IN CASE they are already installed by Pi
- [] pi-delegates: let a task size its turn budget (higher default, `maxTurns` on the launch and the definition, a `Turn budget` section in the skill) — `packages/delegates/docs/issues/turn-budget.md`
- [] pi-delegates: keep the store in `<cwd>/.pi/delegates/` instead of the sessions directory — `packages/delegates/docs/issues/project-local-store.md`
- [] pi-tracker & inquiry: VIM motions for selections
- [] pi-delegates: More insight in delegate sessions from control plane
- [] pi-delegates: Async delegation and delegate continuation on failure (e.g., rate limits)
- [] pi-tui: update session branch in case it changes
- [] pi-delegates: Handle 429 with up to 5 retries before failing
- [] pi-delegates: show a failed run's detail (provider text, turn budget) in `delegate_status` and the failure log — `packages/delegates/docs/issues/failure-detail.md`
