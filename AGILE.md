# Agile in the Swarm terminal

You own the product decisions. OpenCode asks questions and proposes work. The Swarm coordinator queues decisions, runs approved checks and waits for **your acceptance of each increment** before committing and merging locally. Nothing is pushed.

## Start a project

Use PowerShell, Git, Node.js 22+ and OpenCode 2.5.1. For a new checkout, run `.\New-Hackathon.ps1 -Name 'My Project'` from the starter, or run `.\New-SwarmProject.ps1 -Path 'D:\Projects\My Project'` from the portable kit's Swarm terminal. Choose a fresh path.

For an existing project, stop workers and back up the project and local state. Review and merge the updated `template\Swarm.ps1`, `template\scripts` and `template\bench\benchmark.mjs` into the checkout. Keep your routes, tasks, profiles and worktrees. Commit the upgrade before starting new tasks.

Work from a clean, committed `main` checkout. Set a Git author, review the architecture and provide a trusted test suite. Verify model access and overage settings before running `.\Swarm.ps1 confirm '<exact-model-id>' --no-overage` for each intended route. The default coordinator is GPT-6.2 Sol Medium. The usual implementation route is DeepSeek Free. Agile uses confirmed OpenCode routes and existing key rotation. Keep external handoffs in normal Swarm waves.

```powershell
.\Swarm.ps1 agile on --goal 'Let people filter the task list by owner'
.\Swarm.ps1 agile run --workers 2
```

Prefix each `agile` command below with `.\Swarm.ps1`. On first setup choose one source. `--goal` or `--brief TASKS.md` starts discovery when you run. `--tasks tasks.json` imports prepared work and skips discovery. Plain `agile on` initially imports tasks.json. Later it re-enables the saved backlog. `agile off` disables the workflow and keeps state. Regular Swarm commands remain available.

## Answer and review

1. Answer the coordinator in the running terminal. Use a choice number, custom text or comma-separated selections for multiselect. With several decisions open, specify the ID, for example `/answer q4 1,3`. A waiting worker occupies a slot. Other workers with independent scopes can continue.
2. Read the plan, scopes and tests. Choose `approve` only if you trust the project and checks. Tests execute local code, including code they import. Inspect changed tests before authorizing a test checkpoint.
3. Inspect the reported worktree, including new files. Choose `accept` to authorize the tested changes, `revise handle empty input` to request another pass, `reject` to block and retain the draft, or `hold` to return to the checkpoint later.
4. Swarm checks the reviewed snapshot again, serializes local merges and runs the full suite on main. Dependents wait for successful integration. During sprint review, add feedback and choose `continue` or `finish`.

OpenCode's [question tool](https://opencode.ai/docs/tools/) can pause and resume a live turn several times. The [2.5.1 noninteractive runner](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/cli/src/run/noninteractive.ts) cancels questions. Agile uses an authenticated loopback session and replies to [native question forms](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/question.ts). Plan and Git approvals are local controls.

## Change direction

| During a run | Effect |
| --- | --- |
| `/help`, `/status`, `/backlog` | Check commands, sprint, priorities, blockers and reported usage. |
| `/priority ui 1` | Prioritize pending work. Lowest number goes first, subject to prerequisites and approved scope. |
| `/change ui Show archived items` | Add feedback to unfinished work. Active work may require a revision. |
| `/criteria ui Empty results show a reset button` | Replace the task's acceptance criteria. |
| `/retry ui` | Retry an inactive task or revisit a held checkpoint. |
| `/feature Export results`, `/architecture Use existing storage` | Queue discovery for a new feature or record a shared decision. Use a feature for changes to merged work. |
| `/mode autonomous`, `/mode interactive` | Autonomous skips optional reviews. Material decisions and mandatory approvals still need you. |
| `/checkpoints minimal`, `/checkpoints normal`, `/checkpoints frequent` | Adjust prompts. Frequent interactive mode adds pre-test and small-sprint checkpoints. |
| `/pause`, `/resume`, `/stop` | Pause new steps, continue or save and exit. In-flight work can finish. |

Defaults are interactive, normal checkpoints and `--size auto`. Small, medium and large sprints hold up to 1, 3 and 6 tasks. Worker concurrency follows routes.json, capped at three. Each invocation allows 24 planning or task dispatches and up to eight question forms per dispatch. Fallback attempts and model steps can consume additional quota. Waiting for a native answer pauses the worker timer. Use `.\Swarm.ps1 usage` for attempt details.

To save model time on a small fix, import a single approved packet and use `--size small`. Swarm skips discovery and combines review with acceptance in the default checkpoint mode. The coordinator queue forwards worker questions without adding a model request to rewrite each question. Questions, tools and follow-up completions inside one OpenCode prompt can still require several model requests. In a local example with two coordinator questions, two worker questions and an edit, two Swarm prompts resulted in seven model requests. Actual usage depends on the model and task.

Agile supports the existing OpenCode, OpenCode Go, Mistral and OpenAI routes, subject to confirmation. It does not invoke external handoff executables or query another CLI's allowance. For clarity during parallel work, the terminal prints the task ID and decision ID for each question. Use the live slash controls in the running console while the project lock is held. Changing requirements during implementation invalidates stale results. An already running model call can finish before the updated worker packet is sent.

Optional Astra escalation requires a verified model and allowance. Register it with `.\Swarm.ps1 agile astra '<exact-model-id>' --no-overage`. Include `--use-chatgpt-quota` on that run or resume. This flag also allows configured ChatGPT worker fallbacks. Complex tasks or two recorded failures can trigger a choice. `agile astra off` disables escalation.

## Prepare a dependency packet

Save and commit a project file such as `filter.json`. Use fresh IDs and list explicit Node test paths. An empty test list runs the project suite, `npm run test` with package.json or `node --test` otherwise.

```json
{
  "tasks": [
    {"id":"filter","agent":"backend","owned":["src/filter.mjs","test/filter.test.mjs"],"priority":1,
     "prompt":"Implement and test a task filter by owner.","acceptance":["No owner returns all tasks."],
     "tests":["test/filter.test.mjs"]},
    {"id":"ui","agent":"frontend","owned":["src/list.mjs","test/list.test.mjs"],"priority":2,
     "dependsOn":["filter"],"prompt":"Connect the owner picker to the filter and test clearing it.",
     "acceptance":["Clearing the picker restores all tasks."],"tests":["test/list.test.mjs"]}
  ]
}
```

Between runs use `.\Swarm.ps1 agile import filter.json` to append work. Add `--replace-goal` to replace a pending discovery goal with a corrected packet.

## Resume safely

```powershell
.\Swarm.ps1 agile status
.\Swarm.ps1 agile backlog
.\Swarm.ps1 agile resume
```

The first two commands also work in a second terminal. Keep secrets out of answers. `.swarm\agile\state.json` retains decisions, drafts' fingerprints, test results and next actions. After a restart, OpenCode starts a new session with relevant saved answers. Unfinished questions return and unconfirmed approvals expire.

- After holding an increment or test check, use `agile retry ui` before resuming. After rejection, use `agile change ui 'New instructions'`. Between runs, `agile defer ui` sets aside an inactive uncommitted task and its dependents for replanning. Retry restores eligibility.
- After a quota pause, resume after the reported deadline. Inspect partial edits first. A failed integration preserves the merge and blocks downstream work. Resolve conflicts or correct the failure, commit the fix on main and resume for verification.
- After a crash, verify the process recorded in `.swarm\run.lock` and all workers have exited before clearing a stale lock. Inspect the adjacent project worktree and preserve edits. If its `.swarm\opencode.original.json` remains, compare and restore that exact backup to `opencode.json`, then clear the marker. Inspect unexpected commits or changed drafts before retrying. Use a fresh task ID for a changed scope or stale base.
