# Contributing

## Branches

- `main` always builds and passes CI. Don't commit to it directly.
- Work on a short-lived branch named after the change: `feat/…`, `fix/…`, `docs/…`, `build/…`, `ci/…`, `test/…`.
- Open a pull request into `main`. Merge only when CI is green.

## Commits

- One logical change per commit, with the tests passing.
- Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `type(scope): summary`, in the imperative and under about 70 characters. For example: `fix(store): keep the .bak copy when a write fails`.
- Types: `feat`, `fix`, `docs`, `test`, `build`, `ci`, `refactor`, `perf`, `chore`.
- Use the body to say why the change was needed, not what the diff already shows.
- Never rewrite, squash or force-push history that is already on GitHub.

## Before you push

```sh
npm test            # unit tests
npm run test:e2e    # the real app against a mock Ollama, in a throwaway HOME
```

## Releases

1. Update `version` in `package.json` and add an entry to `CHANGELOG.md` ([Semantic Versioning](https://semver.org/)).
2. Commit as `chore(release): vX.Y.Z` and merge it to `main`.
3. Tag `vX.Y.Z` on that commit and push the tag. The Release workflow tests, builds the `.deb`, AppImage and zip, writes `SHA256SUMS` and publishes the GitHub Release.
