# Changesets

Run `npx changeset` in a PR to record a patch, minor, or major release note.
When merged to `main`, GitHub Actions opens a "Version Packages" PR; merging that PR publishes to npm with OIDC provenance and creates a GitHub release.
