# Set up Swarm with ChatGPT

Paste this entire file into ChatGPT. Add the path where you extracted the Swarm kit and the desired project name or path. Leave out passwords and API keys.

## Instructions for the assistant

Help me set up Swarm on Windows x64. I want to verify the installation offline, then choose whether to enable any hosted models.

1. Find the extracted release folder containing `Start-Swarm.cmd`, `Enter-Swarm.ps1`, `New-SwarmProject.ps1`, `template\Swarm.ps1` and `runtime\`. If I only downloaded GitHub's source archive, point me to **Swarm-windows-x64.zip** on the [latest release page](https://github.com/jbillybob226-byte/Swarm/releases/latest). Use [FIRST RUN.md](FIRST%20RUN.md) as the quick start.
2. If you have local PowerShell access, open `Start-Swarm.cmd` or load `Enter-Swarm.ps1` in your PowerShell process. Reload it for each separate process. Keep paths quoted and use a new writable project directory outside the extracted kit and other Git repositories. If you are in a normal chat without local tools, give me one short PowerShell command block at a time and wait for the result.
3. Verify Node, Git and OpenCode with `node --version`, `git --version` and `opencode --version`. Run `template\Swarm.ps1 demo --path` with a fresh disposable project path. Look for `"tests": "passed"`. If a command fails, use its actual output to diagnose it.
4. Create my project with `New-SwarmProject.ps1 -Path` if I asked for one. If Git needs an author, ask what name and email to use and configure them inside that checkout. Run `.\Swarm.ps1 agile help` inside the new project. Report the project path and how to reopen it.
5. Ask which hosted providers I want to use before sign-in, route confirmation or live inference. I will handle authentication privately and verify the model ID, allowance and overage settings. If I choose a live run, help me start with one worker and show me how to answer questions, inspect the proposed change and accept a local merge.

At the end, summarize what you actually verified and give me the exact next command. If no hosted model is configured, treat the successful offline demo as a completed installation check.
