# Hackathon Swarm user manual

Swarm helps you divide a coding project into tasks that can run in separate Git worktrees. You decide what each worker can change, review its changes, and choose what to merge.

## Try Swarm offline first

For an iterative project with in-turn questions and owner-approved commits, see [Agile in the Swarm terminal](AGILE.md). Run `.\Swarm.ps1 agile help` to see commands. The rest of this manual also covers ordinary waves.

Use the [portable kit](START%20HERE.md) for bundled tools. Open PowerShell in your extracted Swarm folder, run `.\Start-Swarm.cmd`, then use the terminal it opens.

```powershell
$demo = Join-Path $env:TEMP ('Swarm demo ' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
& (Join-Path $env:SWARM_DIST_ROOT 'template\Swarm.ps1') demo --path $demo
```

The demo uses mock responses and checks worktree isolation, fallback, integration, merge conflicts, and code grading without a provider login or quota.

## Models and roles

| Model | Exact OpenCode ID | Where it runs |
| --- | --- | --- |
| GPT-6.2 Sol Medium | `openai/gpt-6.2-sol#medium` | Default coordinator, debugger, and code reviewer. Uses the connected ChatGPT account's allowance. |
| DeepSeek V4.1 Flash Free | `opencode/deepseek-v4.1-flash-free` | Default backend, frontend, and test engineer. Uses OpenCode's promotional free route, subject to availability and quota. |
| Big Pickle | `opencode/big-pickle` | Default repository researcher. Uses OpenCode's promotional free route and shares its provider cooldown with DeepSeek. |
| GPT-OSS 20B on Cloudflare Workers AI | `swarm-workers-ai/gpt-oss-20b` in staging, backed by `@cf/openai/gpt-oss-20b` | Passed the live OpenCode read-and-edit test. Available through the staging script. The swarm launcher does not currently accept this provider in `routes.json` or load the staged credential for workers. |
| Gemini 4 Hydrogen | `antigravity/gemini-4-hydrogen-medium` (or `-low`, `-high`, `-xhigh`) via `agy.exe`, and `google/antigravity-gemini-4-hydrogen-*` via OpenCode | Supported by the swarm as an automatic fallback in `routes.json` (once confirmed), via `.\Swarm.ps1 antigravity <id>` / `gemini <id>`, or via `next: "antigravity"` / `"gemini"` in `tasks.json`. |

The OpenCode agent profiles cap coordinator and researcher at 8 steps each, reviewer at 9, debugger and test engineer at 12 each, and backend and frontend at 14 each. The coordinator, researcher, and reviewer are read-only during managed runs. The three primary models have historical live passes. Check the model picker and your account's terms before relying on a route. [OpenCode models](https://opencode.ai/docs/models/) · [OpenCode hosted models](https://opencode.ai/docs/console/models)

The official Codex CLI is an optional manual execution path using its own default model and separate ChatGPT login. A Copilot handoff creates a task packet for use in GitHub's own tooling where eligible. Neither handoff adds a fixed model to the default routes. Luna was probed in earlier validation. Astra and the other models in `PROVIDERS.md` were evaluated as candidates or catalog entries and are outside the shipped routes.

## Use OpenCode to plan and PowerShell to launch

Open the **initialized project folder** in OpenCode. Start a session with the `coordinator` agent and select **GPT-6.2 Sol** with the **Medium** variant if needed. The desktop agent and model pickers control your chat. The managed launcher selects models from `routes.json` when it starts workers. [OpenCode agents](https://opencode.ai/docs/agents/) · [OpenCode models](https://opencode.ai/docs/models/)

You can describe the goal directly in chat before editing `TASKS.md`. Paste this prompt and replace the bracketed text.

> Plan a swarm wave for [feature or hackathon goal]. Read `ARCHITECTURE.md`, `TASKS.md`, and the relevant source. Propose a shared interface and split the work into up to three independent packets. Give each packet a unique ID, a role from `routes.json`, exact owned paths, a short prompt, and a concrete acceptance check. Identify any dependency that needs a later wave. Draft the updated `TASKS.md` and `ARCHITECTURE.md` and the complete `tasks.json` for me to review and save.

When you're happy with the plan, follow up in the same coordinator session.

> I approve this plan. Give me the exact PowerShell commands to run the approved wave from this project, including how to review the worktrees, test, commit, and integrate. Recommend two or three ways to improve quality for this specific plan. Leave execution to me.

The desktop coordinator is read-only. It returns proposed file contents and commands in chat. Review and save the approved drafts yourself, then launch the workers in PowerShell using the steps below.

## Start a project and verify access

Use the Swarm terminal opened by `Start-Swarm.cmd`. Pick a new project path. If you already initialized a project, open its root and start with `health`.

```powershell
$project = Join-Path $env:USERPROFILE 'Swarm Projects\My Hackathon'
& (Join-Path $env:SWARM_DIST_ROOT 'New-SwarmProject.ps1') -Path $project
Set-Location -LiteralPath $project
.\Swarm.ps1 health
```

After initialization and the health check, open your new project folder in OpenCode and start planning with the coordinator once you have access to Sol. Before launching your own wave, save and commit its task packets and confirm the worker model routes you plan to use.

The portable kit provides the tools. Use the Swarm terminal so PowerShell can find them. If `git log -1` shows that the project has no first commit, set your Git author in that checkout and commit the starter before creating worktrees. [Git author setup](START%20HERE.md#2-run-the-demo-and-create-a-project)

`health` reports the CLI, config, agents, authentication listing, and configured model listings. It also checks the optional Antigravity CLI, the separate Codex login, and DNS. A live `probe` checks whether a confirmed model answers. Check remaining quota with the provider. If your existing ChatGPT connection requires a fresh login, run `.\Swarm.ps1 connect openai` and select **Sign in with ChatGPT**. For DeepSeek and Big Pickle, verify their current free access in the picker. Run `.\Swarm.ps1 connect opencode` if prompted to connect the OpenCode account. Before confirming routes, check your account's allowance, billing, and overage settings. Route confirmations apply to the current project and record your check locally. Run the confirmation lines for the models you verified and intend to use.

```powershell
.\Swarm.ps1 confirm 'openai/gpt-6.2-sol#medium' --no-overage
.\Swarm.ps1 confirm 'opencode/deepseek-v4.1-flash-free' --no-overage
.\Swarm.ps1 confirm 'opencode/big-pickle' --no-overage
.\Swarm.ps1 probe --model 'opencode/deepseek-v4.1-flash-free'
```

The probe sends a small live request. You can run it with either of the other confirmed IDs. A Sol probe uses the ChatGPT allowance. If your project configures that model only as a fallback, add `--use-chatgpt-quota` to the probe. To clear a model's local confirmation, run `.\Swarm.ps1 revoke 'provider/model'` with its exact ID.

## Store API keys and monitor limits

Swarm keeps one ordered key list per supported service for your Windows user. From a trusted Swarm project or template, give each key a **public label**. Verify access and overage settings on each account first. The flag records that decision and cannot change provider billing. Enter the key only at the hidden prompt.

```powershell
.\Swarm.ps1 keys add opencode primary --no-overage
.\Swarm.ps1 keys add opencode backup --no-overage --window-minutes 300
.\Swarm.ps1 keys list
```

The key file lives at `%LOCALAPPDATA%\HackathonSwarm\keys\vault.json`. [Windows DPAPI](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/convertfrom-securestring?view=powershell-5.1) encrypts each key for your account on this PC. Labels, fingerprints and quota state are local metadata. Swarm passes only the selected stored key to the worker through its environment. Other software running as you can still access your account's secrets. Use trusted launchers, projects and executables. Never put keys in labels, task files, Git, command arguments or logs. Automation can pipe one key from a trusted secret source to `keys add ... --stdin --no-overage`.

| Service name | Managed routes |
| --- | --- |
| `opencode` | Existing `opencode/*` routes with `confirmed-free`, including the two bundled worker models. |
| `mistral` | Configured `mistral/*` routes with `confirmed-free`. Verify the specific key and model qualify. |
| `opencode-go` | Optional `opencode-go/*` routes with the `api-key` entitlement. Go has its own key list. |
| `openai` | Optional `openai/gpt-*` routes with the `api-key` entitlement. A `chatgpt` route always keeps its existing sign-in and permission rules. |

Add optional routes only after verifying the exact model, plan, and absence of overage. Commit changes to `routes.json` and confirm each exact route in the project. A single model ID must have one entitlement across roles. Key registration alone never confirms a route. OAuth-only tools and standalone staging utilities keep their separate authentication.

Stored keys use the built-in provider in an isolated OpenCode profile. Swarm refuses project overrides for that provider and additional `opencode.jsonc` or `.opencode/opencode.json[c]` files during keyed runs. If you need custom provider settings, keep that service on its existing login.

**Rotation.** Swarm tries eligible keys in insertion order on the same model before the next confirmed route. Quota pauses apply to that key across projects and models for its service. Keys on one account may share a limit. Running requests can finish. A failed worker must stop without observed edits, local changes or a changed HEAD before any automatic retry. Explicit model selection stays on that model. If no keys exist, the original login remains available for `confirmed-free` routes. An `api-key` route always requires a stored key.

**Timing.** Swarm honors provider retry and reset signals with the configured minimum cooldown. Without a signal, a quota error pauses a stored key or managed ChatGPT login for an estimated five hours from the error. Set `--window-minutes` when adding a key for a different estimate. A fresh meter reading or a successful probe can end an estimate early after the minimum delay. A known provider deadline still applies. Keys become eligible in their original order on the next dispatch. An eligibility label alone does not verify remaining usage.

```powershell
.\Swarm.ps1 keys check --chatgpt
.\Swarm.ps1 keys watch --chatgpt --interval-minutes 15
```

`list` is local. `check` reads the [OpenCode Go usage meters](https://opencode.ai/docs/console/go/#usage) for stored Go keys. `--chatgpt` also reads [Codex rate limits](https://developers.openai.com/codex/app-server/) for the signed-in Codex account. These checks send no model prompts. `watch` repeats until Ctrl+C in that terminal, every 15 minutes by default. An unavailable meter shows `unknown`. If several windows are exhausted, Swarm waits for the last applicable reset.

Go dispatch and explicit Codex runs refresh their meters automatically with a five-minute cache. If OpenCode and Codex use the **same ChatGPT account and allowance**, set `"sharedCodexQuota": true` at the top level of `routes.json` to apply Codex readings to managed ChatGPT routes as well. The default keeps the two logins independent.

**Optional live checks cost quota.** For a service without a usage meter, run `.\Swarm.ps1 keys watch --probe 'opencode/deepseek-v4.1-flash-free' --interval-minutes 30` from a project where that exact API model is confirmed. Replace the model as needed. Each cycle sends a short tool-denied request per stored key for that service, skipping disabled keys and enforced wait periods. Use `keys check --probe '<model>'` for one cycle. Probes report whether a request worked, without estimating a balance. See `.\Swarm.ps1 usage` for attempts.

**Maintenance.** Auth or billing errors suspend the affected key. After fixing access or verifying a reset, use `.\Swarm.ps1 keys reset opencode backup` to clear its saved status. Use `.\Swarm.ps1 keys remove opencode backup` to delete the local entry. Revoke compromised credentials at the provider. If a crash leaves `vault.lock`, verify that its process has exited before clearing it. A `.swarm\codex.pending` marker in a worktree likewise requires confirming the Codex worker has stopped before removal.

## Plan, launch, and integrate a wave

1. Plan in OpenCode using the prompt above. If you prefer the PowerShell planner, save a brief in `TASKS.md`, then run `.\Swarm.ps1 plan` from a clean checkout with a confirmed coordinator route. Use `--brief 'path/to/brief.md'` for a different in-project brief.
2. Save the approved brief and status notes in `TASKS.md`, the shared interfaces and acceptance criteria in `ARCHITECTURE.md`, and the executable packets in `tasks.json`. Replace the starter packets with your approved packets for your own project. Give one task ownership of each shared file or directory. If tasks depend on one another, commit a stable interface or stub before launching them, or integrate the prerequisite in an earlier wave.
3. Add the project's test entry point and commit the planning files, task packets, and test setup on `main`. The launcher needs a clean checkout to create worktrees. With `package.json`, the test entry point is `npm run test`. Without it, the launcher runs `node --test` and requires at least one discovered test. For a different tech stack, your package test script can call its existing test runner.
4. Confirm the worker routes you’ll use, save the current commit, and run the wave from PowerShell in the main checkout.

   ```powershell
   $waveBase = (git rev-parse HEAD).Trim()
   .\Swarm.ps1 run --workers 1
   ```

   `--workers 1` runs the wave one packet at a time. Use `--workers 2` or `--workers 3` for independent packets when quota allows. To run just one assignment, use `.\Swarm.ps1 run --id api --workers 1` and replace `api` with your task ID. To use a different committed packet file, add `--tasks 'tasks-wave-2.json'`. Keep that same flag on later recovery, commit, and integration commands for that wave. Give later work fresh task IDs so it starts from the new base.

5. Inspect each worker's files before committing. For example, task `api` in your `My Hackathon` project works in the adjacent `My Hackathon.worktrees\api` folder on branch `swarm/api`. `.\Swarm.ps1 prepare api` prints the path and creates the worktree if needed. Check staged and unstaged changes separately. Open any untracked files listed by `status` and review generated test code before running it.

   ```powershell
   $worker = Join-Path $env:USERPROFILE 'Swarm Projects\My Hackathon.worktrees\api'
   git -C $worker status --short
   git -C $worker diff --cached
   git -C $worker diff
   ```
6. Commit the reviewed changes and integrate them from `main`. The IDs below match the starter packets. Pass your IDs in the order you want them merged. Use the same PowerShell window for `$waveBase`, or paste the base commit hash you saved.

   ```powershell
   .\Swarm.ps1 commit api
   .\Swarm.ps1 commit ui
   .\Swarm.ps1 commit tests
   .\Swarm.ps1 integrate api ui tests
   .\Swarm.ps1 review --base $waveBase
   ```

   Integration checks ownership and runs the project's test command after each merge. If Git reports a conflict, inspect `git status`, resolve the conflicts, and commit the resolution. If tests fail, the completed merge stays on `main`. Fix the failures and rerun `.\Swarm.ps1 test` before integrating remaining tasks. Push or deploy separately when ready.

### Example task packet

This shows the shape for a single backend task. Use it with a matching contract and project paths.

```json
{
  "tasks": [
    {
      "id": "score-api",
      "agent": "backend",
      "owned": ["src/backend"],
      "prompt": "Implement the scoring interface in ARCHITECTURE.md. Empty input returns zero and invalid input returns the documented error. Keep changes in src/backend. Report the public interface and the edge cases covered."
    }
  ]
}
```

Use `owned: []` for a research, coordination, or review task. Give implementation and debugging tasks at least one specific path. Paths are project-relative with forward slashes, and ownership cannot overlap within a wave.

## Recover from quota, tool, or merge failures

| Situation | What to do |
| --- | --- |
| Rate limit or HTTP 429 | From `main`, run `.\Swarm.ps1 recover --id api` with the original task file and quota flags. Use the earliest displayed retry time. DeepSeek and Big Pickle share each OpenCode key's cooldown. Without stored keys they share the project provider cooldown. |
| Worker left edits | Inspect and test the existing worktree. Complete the task there if needed, then use `commit` and `integrate`. Automatic fallback requires a distinct confirmed provider and a clean worktree still at its original commit with no observed edits. The previous worker must have stopped or failed to start. |
| Worker timed out | The default worker timeout is 240 seconds. Inspect the worktree before retrying. For a task in your task file, use `recover`. For `plan`, `review`, or `probe`, use the worktree path shown in the output. If OpenCode's exit is unverified, confirm it stopped, restore `.swarm\opencode.original.json` over the worktree's `opencode.json`, then remove the backup once the restore is verified. |
| Scope violation or merge conflict | Inspect `git status` and the changed paths. Correct out-of-scope changes in the task worktree, or resolve a merge conflict in `main`. Integration can continue after the current state is resolved. |
| Project lock after a crash | Check the PID recorded in the main checkout's `.swarm/run.lock`. Remove the lock only after confirming the previous process exited. |
| Unexpected quota use | Run `.\Swarm.ps1 usage` for status, timings, observed input/output/cache usage, and any catalog cost estimates. Provider billing and remaining quota are checked at the provider. |

## Optional handoffs and practice runs

- **Codex.** Set `"next": "codex"` on a packet to leave it out of `run`. Launch `.\Swarm.ps1 codex api --use-chatgpt-quota` from the main checkout for a clean task worktree. This uses the official Codex CLI in ephemeral mode and its existing separate ChatGPT login. Review and integrate its result like any other task. The flag explicitly authorizes ChatGPT usage for this command.
- **Copilot or a manual editor.** Mark the packet `"next": "copilot"` for a Copilot handoff. `.\Swarm.ps1 handoff api` creates a packet in the project's `.swarm` directory and prints its location. Use the task worktree to edit, then follow the same review and commit steps.
- **Practice and benchmarking.** `.\Swarm.ps1 prepare-exercise --path (Join-Path $env:USERPROFILE 'Swarm Projects\swarm-exercise')` creates a practice project and prepares its worker worktrees. From an initialized project with a confirmed route, `.\Swarm.ps1 benchmark --live --model 'opencode/deepseek-v4.1-flash-free' --path (Join-Path $env:USERPROFILE 'Swarm Projects\swarm-bench-free')` sends live requests and records results in the benchmark project's `.swarm/benchmark.json`. Use a fresh destination each time.

## Cloudflare Workers AI and Gemini status

**Cloudflare.** The live test confirmed account access to GPT-OSS 20B, file reading, editing, and credential reuse across PowerShell sessions. Run the same command to retest. Append `-ReplaceCredentials` only when you want to replace the saved account or token. The token is protected by Windows DPAPI in your Windows profile under `%LOCALAPPDATA%\HackathonSwarm`. The Cloudflare management MCP registration is separate from the model and has separate OAuth. A successful model test does not establish the account's plan or billing settings. [Cloudflare model](https://developers.cloudflare.com/workers-ai/models/gpt-oss-20b/) · [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

```powershell
& (Join-Path $env:SWARM_DIST_ROOT 'cloudflare-staging\Test-WorkersAI.ps1')
```

**Gemini and Antigravity.** The starter's managed Gemini routes use `agy.exe`. Gemini is second for every role, with `antigravity/gemini-4-hydrogen-low` for research and `antigravity/gemini-4-hydrogen-medium` for the other roles. Automatic fallback requires local route confirmation and an eligible account. Explicit Antigravity handoffs use the CLI's own login and can consume its quota directly. For backend, frontend, and test engineer, Sol Medium is third and requires `--use-chatgpt-quota` on the run. OpenCode's Google provider has a separate sign-in through `.\Swarm.ps1 connect google`. Add the exact `google/*` route to your project's `routes.json` before confirming it for managed use. [Portable kit provider setup](START%20HERE.md#optional-tools-and-paths)

## Existing projects

Each initialized project contains its own copy of the launcher and configuration. Updates to the starter or portable kit apply to newly initialized projects. An existing project can adopt `template\Swarm.ps1`, all files in `template\scripts` and `template\bench\benchmark.mjs` through its normal Git review workflow. Keep project-specific task packets, routing and worktrees. Commit the update before creating new worktrees.
