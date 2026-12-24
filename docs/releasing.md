# Releasing ADE

1. Run `npm run check` on a clean `main`. It needs `deslop-please` on `PATH`; the AnTT proofs run only when AnTT is configured (see `proofs/README.md`).
2. Move the `Unreleased` entries of `CHANGELOG.md` under the new version and date. Name the settings schema version if it changed.
3. Set the version: `npm version <x.y.z> --no-git-tag-version`.
4. Commit as `chore: release v<x.y.z>`, then tag: `git tag -a v<x.y.z> -m "ADE v<x.y.z>"`.
5. Check the package contents with `npm pack --dry-run`. `npm pack` builds the tarball.

## Lint debt

`npm run lint` fails only on debt that is not listed in `deslop.allow`. After fixing a listed entry, run
`npm run lint:update-allow` and check that the diff only removes lines. Do not use it to accept new debt
without a reason in the commit message.
