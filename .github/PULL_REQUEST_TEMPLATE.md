## Summary

<!-- What does this PR change and why? -->

## Type

- [ ] fix
- [ ] feat
- [ ] docs
- [ ] test
- [ ] chore / refactor
- [ ] ci

## Related issues

<!-- e.g. Fixes #123 -->

## Testing

- [ ] `bun test` passes
- [ ] `bun run check` passes
- [ ] New or changed behavior is covered by a test against the mocked Fab API in `test/`
- [ ] Manual test notes (optional, e.g. a `dryRun: true` run in the DevTools console on www.fab.com):

## Checklist

- [ ] Minimal diff, no unrelated changes
- [ ] Tests make no live Fab API calls (no requests to fab.com or any other network host)
- [ ] `fab-claim-free.js` is still a single, dependency-free file that can be pasted into the DevTools console
- [ ] The HTTP 429 / 403 stop, the `maxConsecutiveFailures` stop, the request delays, and the preference restore and lock release in `finally` are unchanged or stricter
- [ ] No cookies, CSRF tokens or personal data in code, tests, fixtures, logs or screenshots
- [ ] Docs updated (`README.md` / `docs/how-it-works.md` / the script's header comment) if usage or behavior changed
- [ ] `CHANGELOG.md` updated under `[Unreleased]`
