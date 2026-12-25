# Alice V2 — agent notes

Telegram Serverless bot. Only `.js` under `tgcloud/` is deployed.

- Import SDK as `sdk` / `sdk/db`. Import local modules by relative path with `.js`.
- No npm packages, filesystem, or `setTimeout` at runtime. Use `tasks.enqueue` and `schedules` in `tgcloud.jsonc`.
- SQLite foreign keys are off. Enforce membership and phase changes with unique indexes plus compare-and-swap updates (`phaseToken`).
- Tests: `npm test` (mocks `sdk`).
- Deploy: `npx tgcloud push` then `npx tgcloud migrate`. Do not deploy unless asked.
