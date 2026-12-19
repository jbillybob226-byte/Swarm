import { spawn, execFile, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, parse, resolve } from 'node:path';

// A drive-relative path (including \tools on Windows) still depends on the checkout.
function fullyQualified(path) {
  return isAbsolute(path) && (process.platform !== 'win32' || parse(path).root.length > 1);
}

// Windows executable search can pick up project files before PATH entries.
function onPath(tool) {
  const file = process.platform === 'win32' ? tool + '.exe' : tool;
  for (const entry of (process.env.PATH || '').split(delimiter)) {
    const directory = entry.replace(/^"(.+)"$/, '$1');
    if (!fullyQualified(directory)) continue;
    const candidate = join(directory,file);
    if (isFile(candidate)) return candidate;
  }
}

export function binary(tool) {
  const override = process.env[tool.toUpperCase() + '_EXE'];
  if (override) {
    if (!fullyQualified(override) || !override.toLowerCase().endsWith('.exe') || !isFile(override)) {
      throw Object.assign(new Error(tool + ' override must be an absolute path to an .exe'),{code:'SWARM_TOOL_UNAVAILABLE'});
    }
    return resolve(override);
  }
  const installed = onPath(tool);
  if (installed) return installed;
  const home = process.env.USERPROFILE || '';
  const app = process.env.APPDATA || join(home, 'AppData', 'Roaming');
  if (tool === 'opencode' && fullyQualified(app)) {
    const path = join(app, 'ai.opencode.desktop', 'cli');
    const versions = existsSync(path) ? readdirSync(path).filter(name => /^\d/.test(name)) : [];
    versions.sort((a,b) => b.localeCompare(a, undefined, {numeric:true}));
    for (const version of versions) {
      const exe = join(path, version, 'opencode-cli.exe');
      if (existsSync(exe)) return exe;
    }
    const exe = join(home, 'AppData','Local','Programs','ai.opencode.desktop','resources','opencode-cli.exe');
    if (fullyQualified(exe) && isFile(exe)) return exe;
  }
  if (tool === 'codex' && fullyQualified(app)) {
    const platform = process.arch === 'arm64' ? ['arm64', 'aarch64'] : ['x64', 'x86_64'];
    const pkg = '@openai/codex-win32-' + platform[0];
    const base = join(app, 'npm','node_modules','@openai','codex');
    for (const modules of [join(base,'node_modules'), join(app,'npm','node_modules')]) {
      const exe = join(modules,pkg,'vendor',platform[1]+'-pc-windows-msvc','bin','codex.exe');
      if (existsSync(exe)) return exe;
    }
  }
  if (tool === 'agy') {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const exe = join(local, 'agy', 'agy.exe');
    if (fullyQualified(exe) && isFile(exe)) return exe;
    const binExe = join(local, 'agy', 'bin', 'agy.exe');
    if (fullyQualified(binExe) && isFile(binExe)) return binExe;
  }
  throw Object.assign(new Error(tool + ' executable not found. Set ' + tool.toUpperCase() + '_EXE to its absolute path.'),
    {code:'SWARM_TOOL_UNAVAILABLE'});
}

export function command(exe, args, cwd, options = {}) {
  const { input, timeout = 60000, env = process.env, onStdoutLine } = options;
  return new Promise(resolveResult => {
    const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
    const start = Date.now();
    let stdout = '', stderr = '', timedOut = false, overflow = false;
    let drainTimer, forceTimer, settled = false, exited = false, pendingLine = '', spawnFailed = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      clearTimeout(forceTimer);
      resolveResult({code,stdout,stderr,timedOut,overflow,exited,spawnFailed,ms:Date.now()-start});
    };
    const closePipes = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    };
    const stop = () => {
      if (!child.pid || exited || forceTimer) return;
      if (process.platform === 'win32') {
        const system = process.env.SystemRoot || 'C:\\Windows';
        execFile(join(system,'System32','taskkill.exe'), ['/pid',String(child.pid),'/t','/f'],
          { windowsHide: true, timeout:2000 }, error => { if (error) child.kill(); });
      } else child.kill('SIGKILL');
      forceTimer = setTimeout(() => {
        child.kill();
        closePipes();
        finish(null);
      },3000);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    function collect(stream, add) {
      stream.setEncoding('utf8').on('data', part => {
        if (overflow) return;
        add(part);
        if (stdout.length + stderr.length > 2_000_000) { overflow = true; stop(); }
      });
    }
    collect(child.stdout, part => {
      stdout += part;
      if (onStdoutLine) {
        const lines = (pendingLine + part).split('\n');
        pendingLine = lines.pop();
        for (const line of lines) onStdoutLine(line);
      }
    });
    collect(child.stderr, part => { stderr += part; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.once('error', error => {
      if (!child.pid) {
        spawnFailed = true;
        exited = true; // No worker was started.
        stderr += 'spawn failed: ' + (error.code || 'unknown error');
        finish(1);
      }
    });
    child.once('exit', code => {
      exited = true;
      drainTimer = setTimeout(() => { closePipes(); finish(code); },1000);
    });
    child.once('close', finish);
  });
}

export function git(cwd, args, {accept = [0], ...options} = {}) {
  const exe = onPath('git');
  if (!exe) throw new Error('Git executable not found on PATH.');
  const result = spawnSync(exe, ['-c','core.hooksPath=' + join(cwd,'.swarm','no-hooks'), ...args],
    {cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 4_000_000, ...options});
  if (result.error || !accept.includes(result.status)) {
    const summary = (result.stderr || result.stdout || result.error?.message || '').trim();
    throw new Error('git ' + args[0] + ' failed: ' + summary);
  }
  return result.stdout;
}

export function isFile(path) { return existsSync(path) && statSync(path).isFile(); }
