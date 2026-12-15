# Third-party software

Keep this file and the bundled license and notice files with your copy of Swarm.

| Component | Version | Upstream release or package | Bundled notices |
| --- | --- | --- | --- |
| Node.js and npm | 22.24.0 and 10.9.9 | [Windows x64 archive and source](https://nodejs.org/en/download/archive/v22.24.0) | `runtime/node/LICENSE` and `runtime/node/node_modules/npm/LICENSE` |
| Git for Windows and Git Bash | 2.56.1.windows.2 | [PortableGit release and Git source](https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2) | `runtime/git/LICENSE.txt` and `runtime/git/{ucrt64,usr}/share/licenses/` |
| OpenCode CLI | 2.5.1, Windows x64 baseline | [Native npm package](https://www.npmjs.com/package/@opencode/cli-windows-x64-baseline/v/2.5.1) and [upstream source](https://github.com/anomalyco/opencode/tree/v2.5.1) | `runtime/opencode/LICENSE` |
| OpenAI Codex CLI | 0.177.4, Windows x64 | [Native npm package](https://www.npmjs.com/package/@openai/codex/v/0.177.4-win32-x64) and [upstream release](https://github.com/openai/codex/releases/tag/rust-v0.177.4) | `runtime/codex/LICENSE` and `runtime/codex/NOTICE` |
| Cloudflare skills | `26a7b484ceb2a820a38febe110d190e8cefc7913` | [Pinned upstream source](https://github.com/cloudflare/skills/tree/26a7b484ceb2a820a38febe110d190e8cefc7913) | `cloudflare-setup/LICENSE` |

Git for Windows publishes the [Git build and packaging scripts](https://github.com/git-for-windows/build-extra), [SDK source and build workflow](https://gitforwindows.org/technical-overview.html), [MinGW package recipes](https://github.com/git-for-windows/MINGW-packages), and [MSYS2 package recipes](https://github.com/git-for-windows/MSYS2-packages). Keep source access alongside any redistributed copy as required by the component licenses.

The Node and Git downloads were verified against their publishers' SHA-256 digests. The OpenCode and Codex npm packages were verified against the npm registry's SHA-512 integrity records.

The optional Antigravity helper downloads the standalone CLI directly from Google into the recipient's Windows profile. [Google Antigravity terms](https://antigravity.google/terms/)
