# Releases

## Prepare the source

These steps require a Git source checkout, not an extracted plugin. Edit release identity, version, and presentation in root `plugin.json`, and the portable stdio entry in root `mcp.json`. Run `npm run manifests:sync` once to update `package.json`, the native adapters, and `compatibility/native/`, including after a version change. Commit the generated tree with the source changes: the Git marketplaces install it from `main`, which a release reaches only through the gates below. Keep the release MCP environment empty; check, sync and package reject local overrides. For a private install, set the local configuration at install time instead.

The plugin identity, skill namespace, npm package name, and release archive identity are all `gotcontext-bridge`. The native deployment stores its portable inputs in `config/plugin-source.json` and `config/mcp-source.json` so portable discovery does not change what Codex loads. It retains Codex's native `env_vars`; Claude uses a plugin-only inline server definition with supported nonsecret environment references, not a project `.mcp.json`. For Google Antigravity (App, IDE, and CLI), `scripts/install.mjs` stages `~/.gemini/config/plugins/gotcontext-bridge/` (`plugin.json`, `mcp_config.json`, root `hooks.json`) and `~/.gemini/config/sidecars/gotcontext-bridge-host/sidecar.json` without reading or editing `config.json` or `user_config.json`. For OpenCode v2 (CLI/TUI, Desktop App, Web, and ACP), `scripts/install.mjs` stages a standalone runtime in `<opencodeConfigDir>/gotcontext-bridge/`, installs `<opencodeConfigDir>/skills/use-bridge/SKILL.md`, and updates `mcp.servers["gotcontext-bridge"]` in `<opencodeConfigDir>/opencode.json` (or strict-JSON `opencode.jsonc`, leaving commented `opencode.jsonc` files untouched, never editing permissions/policies, and never persisting passwords). The installer stamps the staged Claude/Codex version in their manifests and Claude launch arguments so an applied interactive reload sees a configuration change.

Agent Plugins 1.0 cannot express native `env_vars`. The separate portable archive uses `${PLUGIN_ROOT}` and still requires a host that supplies the native application context. It does not replace the default native deployment.

## Validate the candidate

The Git marketplaces install the generated runtime from `main`, so a commit there is already a release. Prepare the release as a pull request whose branch contains the current `main`: the change, the version bump and the synchronized generated runtime. Its CI tests and packages on Windows and macOS across Node.js 20, 24 and 26; a candidate with failing CI is not published. CI does not run again on `main`. Nothing reaches `main` or a tag until every gate below passes on that exact commit.

Run the gates in a fresh, clean checkout of the candidate so the tested tree and the uploaded assets cannot come from different revisions. On Windows PowerShell, for example:

```powershell
$version = 'X.Y.Z' # Replace with the version being released.
$tag = "v$version"
$pr = 0 # Replace with the pull request number.
git fetch --no-tags origin "refs/pull/$pr/head"
if ($LASTEXITCODE -ne 0) { throw 'Could not fetch the pull request from origin' }
$candidate = git rev-parse --verify 'FETCH_HEAD^{commit}'
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the candidate' }
$checkout = "../bridge-release-$version"
git worktree add --detach $checkout $candidate
if ($LASTEXITCODE -ne 0) { throw 'Could not check out the candidate commit' }
Set-Location -LiteralPath $checkout -ErrorAction Stop
$changes = git status --porcelain
if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Could not verify a clean checkout' }
$head = git rev-parse --verify HEAD
if ($LASTEXITCODE -ne 0 -or $head -ne $candidate) { throw 'Could not verify the candidate checkout' }
if ((node -p "require('./package.json').version") -ne $version) { throw 'Candidate and release version differ' }
npm run manifests:check
if ($LASTEXITCODE -ne 0) { throw 'Manifest check failed' }
npm test # Run under Node.js 26, then again under Node.js 22.
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
npm run package
if ($LASTEXITCODE -ne 0) { throw 'Packaging failed' }
claude plugin validate dist/marketplace
if ($LASTEXITCODE -ne 0) { throw 'Claude marketplace validation failed' }
```

The packager writes these artifacts under `dist/`:

- `gotcontext-bridge-<version>.zip`: the native compatibility plugin and local installer (Claude Code, Codex, Google Antigravity, and OpenCode) for Windows or the macOS workflow.
- `gotcontext-bridge-marketplace-<version>.zip`: a self-contained marketplace for Claude Code and Codex.
- `gotcontext-bridge-portable-<version>.zip`: the Agent Plugins 1.0 package for hosts that provide the required native application context.
- `marketplace/`: the same marketplace unpacked for inspection.
- `SHA256SUMS`: SHA-256 checksums for all three archives.

The archives include runtime code, documentation, and the MIT license. They exclude Git history, test fixtures, local state, credentials, and installer backups. ZIP entry timestamps are fixed for reproducible builds.

## Publish the validated commit

Only after every gate passes, merge the pull request, then tag the merge commit. Its files must be identical to the candidate's. If they differ, `main` moved after the tests: stop, run the workflow on `main` by hand (`gh workflow run test.yml --ref main`) and repeat the gates there. An existing tag is never reused: if `$tag` exists locally or on `origin`, stop and inspect it.

```powershell
$localTag = git tag --list $tag
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect local tags' }
if ($localTag) { throw "Tag $tag exists locally: inspect it before publishing" }
git ls-remote --exit-code --refs --tags origin "refs/tags/$tag"
switch ($LASTEXITCODE) {
  0 { throw "Tag $tag exists on origin: inspect it before publishing" }
  2 { } # Successful query, no matching ref.
  default { throw 'Could not inspect tags on origin' }
}
gh pr merge $pr --merge --match-head-commit $candidate
if ($LASTEXITCODE -ne 0) { throw 'Could not merge the tested candidate' }
git fetch --no-tags origin refs/heads/main
if ($LASTEXITCODE -ne 0) { throw 'Could not fetch main from origin' }
$release = git rev-parse --verify 'FETCH_HEAD^{commit}'
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve main' }
git diff --quiet $candidate $release
if ($LASTEXITCODE -ne 0) { throw 'main differs from the tested candidate' }
git tag -a $tag $release -m $tag
if ($LASTEXITCODE -ne 0) { throw 'Could not create the tag' }
git push origin "refs/tags/$tag"
if ($LASTEXITCODE -ne 0) { throw 'Could not push the tag' }
$remoteTag = git ls-remote --exit-code origin "refs/tags/$tag^{}"
if ($LASTEXITCODE -ne 0) { throw 'Could not verify the published tag on origin' }
if (($remoteTag -split "`t")[0] -ne $release) { throw 'The remote tag does not point to the release commit' }
```

From the same verified checkout, upload the three ZIPs and checksum file from the build the gates checked. Write the release notes in a file outside the repository and start them with `# GotContext Bridge X.Y.Z`, using the version without the leading `v`. Give the GitHub release a separate title in the form `vX.Y.Z — User-visible change`.

```powershell
$notesFile = '<path to the release notes>'
$releaseTitle = "$tag — <short description of this release’s main change>" # Replace the text in angle brackets.
gh release create $tag `
  "dist/gotcontext-bridge-$version.zip" `
  "dist/gotcontext-bridge-marketplace-$version.zip" `
  "dist/gotcontext-bridge-portable-$version.zip" `
  dist/SHA256SUMS `
  --verify-tag --title $releaseTitle --notes-file $notesFile
```

Do not commit `dist/`. If the tag or release already exists, confirm it points to the intended commit and inspect its assets before replacing anything.

## Local marketplace

```powershell
claude plugin marketplace add ./dist/marketplace
claude plugin install gotcontext-bridge@gotcontext-bridge --scope user --json
codex plugin marketplace add ./dist/marketplace
codex plugin add gotcontext-bridge@gotcontext-bridge --json
```

The generated catalogs use `./plugins/gotcontext-bridge`. Keep that directory and both catalogs together.

## Git marketplace

See [Git marketplace install](REFERENCE.md#git-marketplace-install) for the Git marketplace commands. The Git catalog is named `gotcontext-bridge`. Both source catalogs select the generated `compatibility/native/` directory; Codex uses a Git subdirectory source. The local installer's separate Claude catalog is named `gotcontext-bridge-local`.

## Directory submission references

Git and local marketplaces are separate from OpenAI's universal public directory. The current bridge depends on local application interfaces, an optional macOS SSH route, and a stdio server. The standard public MCP submission path requires a production HTTPS endpoint, and the plugin guidelines restrict unofficial third-party connectors. A portable ZIP does not remove those architecture and review constraints. Consult OpenAI about local application support before planning public submission.

The current OpenAI submission guide starts with a plugin ZIP, automated metadata/skill checks, MCP connection and review, followed by publication. Some companion pages still describe earlier submission forms; use the submission guide below for the current flow. Keep reviewer credentials in the submission portal, outside release archives.

- [OpenAI plugin submission](https://developers.openai.com/plugins/deploy/submission)
- [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins)
- [OpenAI plugin extensions](https://developers.openai.com/plugins/build/extensions)
- [OpenAI plugin UI guidelines](https://developers.openai.com/plugins/concepts/ui-guidelines)
- [MCP Apps overview and lifecycle](https://apps.extensions.modelcontextprotocol.io/api/documents/overview.html)
- [Claude Desktop local MCP servers and extensions](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)
- [Claude plugin submission](https://claude.com/docs/plugins/submit)
- [Claude marketplace distribution](https://code.claude.com/docs/en/plugin-marketplaces)
