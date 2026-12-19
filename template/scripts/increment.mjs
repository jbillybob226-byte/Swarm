import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { command, git, isFile } from './process.mjs';
import { owns, pendingWorker, validateDiff } from './worktree.mjs';

function regularFile(root,name) {
  const path = join(root,name);
  return lstatSync(path,{throwIfNoEntry:false})?.isFile() &&
    relative(path,realpathSync.native(path)) === '';
}

export function isTestPath(name) {
  // Apply the same path and reserved-name rules as a task's owned files.
  return typeof name === 'string' && !name.startsWith('-') && owns({owned:[name]},name) &&
    !/(?:^|\/)node_modules\//i.test(name) &&
    /(?:^|\/)(?:(?:tests?|__tests__)\/.+|(?:[^/]+\.)?(?:test|spec))\.[cm]?[jt]s$/i.test(name);
}

// Keep only aggregate counts. Test output may contain project data or secrets.
function assess(text,npm) {
  const counts = {};
  for (const [,key,value] of text.matchAll(/^(?:#|ℹ)\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/gm)) {
    counts[key] = Number(value);
  }
  if (counts.fail || counts.cancelled) return [false,'Tests failed or were cancelled.'];
  if (counts.tests !== undefined || counts.pass !== undefined) {
    if (!counts.tests || !counts.pass || (counts.skipped || 0) + (counts.todo || 0) >= counts.tests) {
      return [false,'No tests passed. Check for missing or skipped tests.'];
    }
    return [true,counts.pass + ' of ' + counts.tests + ' tests passed.'];
  }
  if (!npm) return [false,'No Node test totals reported.'];
  // npm projects can use other runners. Reject known empty and skipped
  // summaries while preserving custom scripts whose only signal is exit code.
  const lines = text.split(/\r?\n/).map(line=>line.trim());
  const totals = lines.filter(line=>/^(?:tests?:?\s+)?\d+ (?:tests?|passed|passing|pending|skipped)\b/i.test(line));
  const passed = totals.map(line=>line.match(/\b([1-9]\d*) (?:passed|passing)\b/i)).find(Boolean);
  if (passed) return [true,passed[1]+' tests passed.'];
  if (lines.some(line=>/^(?:no tests?\b|all tests? (?:were )?skipped\b|tests?:?\s+0\b)/i.test(line)) ||
      totals.some(line=>/\b(?:0 (?:tests?|passed|passing)|\d+ (?:skipped|pending))\b/i.test(line))) {
    return [false,'npm test reported no runnable tests.'];
  }
  return [true,'npm test exited 0 (no counts)'];
}

export async function testIncrement(cwd,testFiles = []) {
  const start = performance.now();
  const result = (passed,summary) => ({passed,summary,ms:Math.round(performance.now()-start)});
  try {
    const root = realpathSync.native(cwd);
    if (!Array.isArray(testFiles) || !testFiles.every(file=>isTestPath(file) && regularFile(root,file))) {
      return result(false,'Use existing, project-relative Node test files without links, flags or globs.');
    }
    const npm = !testFiles.length && isFile(join(root,'package.json'));
    const cli = join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
    if (npm && (!regularFile(root,'package.json') || !isFile(cli))) {
      return result(false,'Project tests require a local package.json and npm with Node.');
    }
    const args = npm ? [cli,'run','test'] : ['--test','--test-reporter=tap'];
    if (testFiles.length) args.push('--',...testFiles);
    // Node refuses nested test discovery if the launcher's test context leaks.
    const env = {...process.env};
    delete env.NODE_TEST_CONTEXT;
    const run = await command(process.execPath,args,root,{env});
    if (run.timedOut) return result(false,'Test command timed out.');
    if (run.overflow) return result(false,'Test output exceeded the limit.');
    if (!run.exited || run.code !== 0) return result(false,'Test command failed. Inspect the tests in the worktree.');
    return result(...assess(stripVTControlCharacters(run.stdout+'\n'+run.stderr),npm));
  } catch {
    return result(false,'Could not validate test paths or start the test command.');
  }
}

function fileHash(path) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(65536);
  const fd = openSync(path,'r');
  try {
    let bytes;
    while ((bytes = readSync(fd,buffer)) > 0) hash.update(buffer.subarray(0,bytes));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export function snapshot(task,wt) {
  if (pendingWorker(wt)) throw new Error('Confirm the worker has stopped before reviewing this increment.');
  const head = wt.head();
  const files = validateDiff(task,wt).sort();
  // The index contains staged blob IDs and modes, including staged content
  // subsequently overwritten in the working tree. Never stage files to hash them.
  const index = git(wt.path,['ls-files','--stage','-z']);
  if (/(?:^|\0)\d+ [a-f0-9]+ [123]\t/.test(index)) throw new Error('Resolve Git conflicts before review.');
  const hash = createHash('sha256').update(JSON.stringify([wt.base,head,index]));
  for (const file of files) {
    const path = join(wt.path,file);
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (stat && !stat.isFile() && !stat.isDirectory()) throw new Error('Review requires ordinary files.');
    const content = !stat ? 'deleted' : stat.isDirectory() ? 'directory' : fileHash(path);
    hash.update(JSON.stringify([file,stat?.mode,content]));
  }
  if (pendingWorker(wt) || head !== wt.head()) throw new Error('Worktree changed during review.');
  return {head,digest:hash.digest('hex'),files};
}
