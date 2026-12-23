# Contributing to BeamVault

Contributions are welcome under the MIT License.

## Development Workflow

1. Fork and clone the repository.
2. Run `npm test` to verify all unit and integration tests pass before making changes.
3. Keep `server/server.js` dependency-free unless there is a compelling reason to add a package.
4. Add test cases in `tests/test_suite.mjs` for any new room, quota, timer, or signaling behavior.
5. Re-run `npm test` and open a pull request describing what changed and why.
