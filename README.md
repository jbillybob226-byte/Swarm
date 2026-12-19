# Swarm

Swarm is a Windows x64 kit for running OpenCode workers in isolated Git worktrees. It includes an offline demo, an interactive Agile workflow and optional API-key rotation.

## Run Swarm

Download **Swarm-windows-x64.zip** from the [latest release](../../releases/latest).
Extract the whole ZIP and double-click **Start-Swarm.cmd**. Follow [First run](FIRST%20RUN.md) to validate the kit and create a project. To have ChatGPT guide setup, give it [SETUP WITH AI.md](SETUP%20WITH%20AI.md) and the folder where you extracted the kit.

[Start here](START%20HERE.md) covers provider setup. The [Agile guide](AGILE.md) covers live questions, sprints and owner approvals. The [Swarm user manual](SWARM%20USER%20MANUAL.md) covers normal waves, quota and recovery. Live runs require your own provider access.

## Build on Swarm

This repository contains the editable launchers, starter template, and optional examples and integrations. Use a separate copy for development. The portable runtime lives in the Windows release archive. To assemble a customized kit, copy its runtime folder alongside the launchers in your working copy. See [Third-party software](THIRD-PARTY.md) for the bundled versions and source links.
