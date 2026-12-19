# CRM Fork Addendum

## Document the Extensions

- Update [CRM-EXTENSIONS.md](CRM-EXTENSIONS.md) whenever an extension is added, changed, or removed. Describe its purpose, supported behavior and requirements, and the source files and tests that implement it.
- Document only the extensions and their public interfaces. Do not copy data from any project that uses the tool: task numbers or titles, repository names or URLs, branch names, absolute paths, people, settings with real project values, logs, or Markdown content. Use synthetic data when an example is necessary. Relative paths to this fork's implementation and public configuration keys are appropriate.
- Keep work tracking in the originating project. Do not add its cards to this fork or copy their identifiers into commits, pull requests, or release notes. Use descriptive subjects without external task identifiers.
- Apply the same rule to build inputs and release notes. Do not bundle worktrees, project boards, workspace settings, or credentials in a release.

## Number and Publish Releases

- For an upstream sync, read `<upstream-version>` from `package.json.version` at the target upstream commit. Include that version and the full upstream commit SHA in the sync PR.
- Display versions as `<upstream-version>-С<revision>`, where `С` is Cyrillic (U+0421). Increment the revision for each release on the same package version, even if the upstream SHA changes. Start at `С1` for a new package version. For example, upstream `f205765ae432c179cf21d5c634beb1c513032941` (v2.0.0) has package version `2.0.0`, so the first fork version is `2.0.0-С1` (ASCII tag `workcrm-2.0.0-c1`). Never reuse a released version or move its tag.
- For new GitHub releases, use only the displayed version as the title (for example, `2.0.0-С1`), without the `WorkCRM` prefix. Do not rename published releases.
- Keep `package.json`'s `version` at the upstream base, and set `backlogForkSuffix` to the corresponding `С` and revision. The displayed fork version is not an npm SemVer version. Use an ASCII GitHub tag `workcrm-<upstream-version>-c<revision>`; do not use a `v` tag or invoke the upstream npm release workflow.
- Release from a verified commit in the fork's `main`. Run the packaging smoke check and attach the standalone Windows x64 binary as `backlog-windows-x64.exe`. Verify that the exact public download works without credentials and matches the local SHA-256. A direct download URL is specific to its tag; removing the asset breaks consumers pinned to that URL.
