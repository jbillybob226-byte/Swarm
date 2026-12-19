# Swarm first run

Swarm runs OpenCode workers in separate Git worktrees on Windows x64. Use the offline demo to check your install. It needs no account, API key, or model quota.

1. Download **Swarm-windows-x64.zip** from [GitHub Releases](https://github.com/jbillybob226-byte/Swarm/releases/latest). Extract the entire ZIP to a writable folder, such as `C:\Swarm`.
2. Open `Start-Swarm.cmd` in the extracted folder. Use the PowerShell window it opens.
3. Paste these commands to run the demo and create a starter project. Choose a different project folder if `Swarm Projects\My Project` already exists.

```powershell
$projects = Join-Path $env:USERPROFILE 'Swarm Projects'
$demo = Join-Path $projects ('Demo-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$project = Join-Path $projects 'My Project'
& (Join-Path $env:SWARM_DIST_ROOT 'template\Swarm.ps1') demo --path $demo
& (Join-Path $env:SWARM_DIST_ROOT 'New-SwarmProject.ps1') -Path $project
Set-Location -LiteralPath $project
.\Swarm.ps1 agile help
```

The demo should report `"tests": "passed"` and three concurrent workers. If initialization reports that a Git author is missing, set `user.name` and `user.email` with `git config --local` in your project, then run `git add --all` and `git commit -m 'Initialize Swarm project'`.

## Start your first Agile run

Check which models your own provider accounts can use. Follow [the provider setup section](START%20HERE.md#3-connect-the-providers-you-want-to-use) to confirm only the routes you intend to use. Live runs require provider access and can consume quota.

```powershell
.\Swarm.ps1 agile on --goal 'Describe the outcome you want'
.\Swarm.ps1 agile run --workers 1
```

Answer questions in the Swarm terminal. When several questions are pending, use `/answer qN <answer>` with the displayed ID. Approve the plan and tests, then inspect each increment before accepting its local merge. Use `/feature` to add work and `/stop` to save progress. Run `.\Swarm.ps1 agile resume` from the same project to continue. See [the Agile guide](AGILE.md) for all controls.

To reopen the project later, launch `Start-Swarm.cmd` from the kit and change directory to your project again. If a bundled tool is missing, check that you extracted the entire **Windows ZIP**. The GitHub **Source code** archive contains editable source without the bundled tools.

## Set it up with ChatGPT

Attach or paste [SETUP WITH AI.md](SETUP%20WITH%20AI.md) into your own ChatGPT conversation. Include the folder where you extracted the ZIP and, optionally, your desired project path. ChatGPT can guide you one step at a time in a normal chat. With local PowerShell access, it can perform the offline setup and verify the result.
