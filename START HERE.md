# Start here

Swarm is a Windows x64 kit for planning and running coding tasks in isolated Git worktrees. It comes with Node.js and npm, Git and Bash, OpenCode, and the Codex CLI. Extract the whole folder to a short path you can write to, such as C:\Swarm, and run it directly. Copy or ZIP this folder for distribution, keeping the folder structure and the third-party notices. Keep your active projects outside the kit so you can move or replace the kit independently.

## 1. Open Swarm

Use [First run](FIRST%20RUN.md) for the shortest path from ZIP to project, or hand [Setup with AI](SETUP%20WITH%20AI.md) to your own ChatGPT.

For optional interactive development, see [Agile in the Swarm terminal](AGILE.md). The portable terminal can launch Agile with Node, Git, Bash and OpenCode alone.

The optional [shared key store and quota watcher](SWARM%20USER%20MANUAL.md#store-api-keys-and-monitor-limits) work across projects on this Windows account. The kit contains no keys.

Double-click `Start-Swarm.cmd`, or open PowerShell in the kit folder and run:

```powershell
.\Start-Swarm.cmd
```

In the terminal it opens, run `node --version`, `git --version`, and `opencode --version`. Use this terminal for the remaining steps. The launcher sets tool paths and the script execution policy for that terminal session only. To use an existing PowerShell terminal whose policy permits these scripts, run `. .\Enter-Swarm.ps1` from the kit folder.

## 2. Run the demo and create a project

Pick a writable local folder outside existing Git repositories. The demo location and the project location must be new. This example uses a folder under your Windows user profile. Change the paths if you prefer another location.

```powershell
$workspace = Join-Path $env:USERPROFILE 'Swarm Projects'
$demo = Join-Path $workspace ('Demo-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$project = Join-Path $workspace 'My Project'

& (Join-Path $env:SWARM_DIST_ROOT 'template\Swarm.ps1') demo --path $demo
& (Join-Path $env:SWARM_DIST_ROOT 'New-SwarmProject.ps1') -Path $project
Set-Location -LiteralPath $project
```

The demo uses mock providers and runs without a provider login or model quota. The initializer creates a Git repository on `main`. Run `git log -1` to check for the first commit. If Swarm asks for a Git author, use your own name and chosen Git email:

```powershell
git config --local user.name 'Your name'
git config --local user.email 'Your Git email'
git add --all
git commit -m 'Initialize Swarm project'
```

## 3. Connect the providers you want to use

Run `.\Swarm.ps1 health` from the new project. Provider and model availability depend on your account and network. You can keep using the local demo while setting up live providers.

1. For the primary coordinator, debugger, and reviewer, run `.\Swarm.ps1 connect openai` and choose **Sign in with ChatGPT** in OpenCode. Use an eligible account with access to the configured Sol Medium model.
2. For DeepSeek Free and Big Pickle, check the current cost and model IDs in OpenCode. If the catalog requires a connection, use `.\Swarm.ps1 connect opencode`.
3. Check each route's included allowance and overage terms before confirming it. Confirm the exact model only after you verify its access and terms. The following are the bundled route IDs:

   ```powershell
   .\Swarm.ps1 confirm 'openai/gpt-6.2-sol#medium' --no-overage
   .\Swarm.ps1 confirm 'opencode/deepseek-v4.1-flash-free' --no-overage
   .\Swarm.ps1 confirm 'opencode/big-pickle' --no-overage
   ```

4. When you authorize a live request, probe one confirmed model. For example:

   ```powershell
   .\Swarm.ps1 probe --model 'opencode/deepseek-v4.1-flash-free'
   ```

Run only the confirmation commands for your verified routes. If an exact ID has changed, check the provider's catalog and update and commit your project copy of `routes.json` before confirming the replacement. `.\Swarm.ps1 revoke '<model-id>'` removes a local confirmation. Implementation fallback to the ChatGPT route requires `--use-chatgpt-quota` for that run. Hosted providers use your own login. Keep credentials in the provider's login flow or secure prompt.

## 4. Run a coding wave

The [Swarm user manual](SWARM%20USER%20MANUAL.md) includes an example task packet and detailed recovery steps.

1. Write the shared contract in `ARCHITECTURE.md` and the plan in `TASKS.md`. With a confirmed coordinator route, `.\Swarm.ps1 plan` can propose tasks.
2. Review the plan and fill out `tasks.json` using the included examples. Give each task a distinct ID, non-overlapping owned paths, acceptance criteria, and any prerequisites. Commit the contract, task definitions, and acceptance tests before creating worktrees.
3. Save the starting commit with `$baseCommit = git rev-parse HEAD`. Run `.\Swarm.ps1 run --workers 1` for a first wave. Use `--workers 2` or `--workers 3` when your providers and tasks permit. `--id api` selects one task. `--tasks tasks-wave-2.json` selects another committed task file.
4. Run `.\Swarm.ps1 prepare api` to see its worktree path. Swarm stores worktrees beside the project in a folder such as `My Project.worktrees`. Check `git status --short`, `git diff --cached`, and `git diff` inside each worktree. Open untracked files separately and review generated tests before running them.
5. Back in the main checkout, use `.\Swarm.ps1 commit api` to commit the reviewed task. After committing the selected tasks, use `.\Swarm.ps1 integrate api ui tests`, substituting the reviewed task IDs in dependency order. The project test command runs during integration. With a `package.json` it uses `npm run test`. Otherwise it runs `node --test` and requires at least one test. Run `.\Swarm.ps1 review --base $baseCommit` for a model-assisted review.
6. Check `.\Swarm.ps1 usage` for metering. On a failed run, follow the printed `recover` command. Inspect edits in the task worktree before retrying. If integration stops on a conflict or failing test, inspect `git status` and review the state before resuming. `.\Swarm.ps1 help` lists the commands.

## Optional tools and paths

- **Codex CLI.** The bundled CLI uses a separate OAuth login. Run `codex login` and `codex login status`. On a clean task worktree, `.\Swarm.ps1 codex api --use-chatgpt-quota` launches Codex for task `api`. Set `"next": "codex"` in the task file when you want to route it there explicitly. [Codex CLI documentation](https://developers.openai.com/codex/cli/)
- **Antigravity / Gemini.** Eligible recipients aged 18 or older can run `& (Join-Path $env:SWARM_DIST_ROOT 'Get-AntigravityCli.ps1')` from the Swarm terminal. The helper downloads and verifies Google's CLI into `%LOCALAPPDATA%\agy\bin`. The desktop app is optional. Start the CLI with `& (Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe')` and complete Google's sign-in flow. From your Swarm project run `.\Swarm.ps1 health`, then verify access before confirming `antigravity/gemini-4-hydrogen-medium` or `antigravity/gemini-4-hydrogen-low`. Use `.\Swarm.ps1 antigravity api` or `.\Swarm.ps1 gemini api` for an explicit task. Tasks may also set `"next": "antigravity"` or `"next": "gemini"`. For a custom CLI location, set `$env:AGY_EXE = 'C:\path\to\agy.exe'`. For supported OpenCode `google/*` routes, use `.\Swarm.ps1 connect google` with an eligible account and configure the exact route in `routes.json`. [Google Antigravity CLI setup](https://antigravity.google/docs/getting-started/?tab=cli) · [Google Antigravity eligibility](https://antigravity.google/docs/faq/)
- **Copilot or manual handoff.** Use `"next": "copilot"` (or `"next": "codex"` for a manual Codex handoff), then `.\Swarm.ps1 handoff api` to generate the packet. Open the specified worktree in the eligible tool and review it before committing.
- **Cloudflare Workers AI.** The kit includes the original standalone file-read/edit test and staged MCP and skills. For the test, use `& (Join-Path $env:SWARM_DIST_ROOT 'cloudflare-staging\Test-WorkersAI.ps1')` from the Swarm terminal after verifying your Cloudflare access and plan. Enter your own Account ID and scoped Workers AI token at its prompts. Windows protects the saved token for your local user. Pass `-ReplaceCredentials` to change accounts. See `cloudflare-setup` for the separate MCP config and skills. The bundled managed routes do not use Cloudflare. [Cloudflare Workers AI documentation](https://developers.cloudflare.com/workers-ai/)
- **Test fixtures.** `.\Swarm.ps1 prepare-exercise --path <new-path>` creates a practice exercise and worktrees. `.\Swarm.ps1 benchmark --live --model '<confirmed-model-id>' --path <new-path>` uses live requests and may consume quota. Run it from a configured project after approving that usage.
- **Tool overrides.** The kit ships the starter's tested OpenCode version. To try another compatible build, point `OPENCODE_EXE` or `CODEX_EXE` to the full path of that CLI's `.exe` in your Swarm terminal before using the relevant command.
- **Recovery after a crash.** If `recover` reports `exit-unverified`, verify the worker has exited. Restore the exact `.swarm\opencode.original.json` backup over that worktree's `opencode.json`, then clear the backup only after confirming restoration. Clear a stale `.swarm\run.lock` in the main project only after verifying the recorded process has exited.

To hand setup to an AI with access to your Windows machine, give it [SETUP WITH AI.md](SETUP%20WITH%20AI.md). The [third-party notices](THIRD-PARTY.md) identify the tools and versions that ship in this kit.

The _reference_ folder contains historical provider and validation notes from the original project.
