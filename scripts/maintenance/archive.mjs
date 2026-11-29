import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { processSnapshot } from './guard.mjs';
import { absolutePath, assertNarrowRoot, pathKey, refusal, relativeWithin } from './policy.mjs';
import { windowsInspectionSource } from './windows-inspection.mjs';

const workerFile = fileURLToPath(new URL('./archive-worker.ps1', import.meta.url));
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const authorizingWorkers = new WeakMap();
const childIsLive = child => !child.killed && child.exitCode === null && child.signalCode === null;

async function identifyDeleteWorker(child, executable, args, target) {
  if (!child.pid || !childIsLive(child) || relativeWithin(target, workerFile) !== null ||
      relativeWithin(target, executable) !== null) return null;
  try {
    const [row] = await processSnapshot(child.pid);
    if (!childIsLive(child) || row?.parentPid !== process.pid || !Number.isFinite(Date.parse(row.processStartedAt)) ||
        pathKey(row.executable) !== pathKey(executable)) return null;
    const argv = row.commandLine?.match(/"[^"]*"|[^\s"]+/g)?.map(arg => arg.replace(/^"|"$/g, ''));
    if (argv?.length !== args.length + 1 || pathKey(argv[0]) !== pathKey(executable) ||
        args.some((arg, index) => arg !== argv[index + 1])) return null;
    return { child, row, target: pathKey(target) };
  } catch {
    return null;
  }
}

export function isAuthorizingDeleteWorker(proof, target, processRow) {
  const worker = authorizingWorkers.get(proof);
  if (!worker || !target || worker.target !== pathKey(target) || !childIsLive(worker.child)) return false;
  const { row } = worker;
  return row.pid === processRow.pid && row.parentPid === processRow.parentPid &&
    row.processStartedAt === processRow.processStartedAt && row.executable === processRow.executable &&
    row.commandLine === processRow.commandLine;
}

export async function nativeArchiveOperation(operation, payload, authorize, commitScope) {
  if (process.platform !== 'win32') throw refusal('The native ZIP helper is available on Windows');
  const system = absolutePath(process.env.SystemRoot || 'C:\\Windows');
  const executable = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', workerFile];
  const child = spawn(executable, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: AbortSignal.timeout(40 * 60 * 1000),
  });
  const done = new Promise(resolve => child.once('close', resolve));
  let spawnError;
  child.on('error', error => { spawnError = error; });
  child.stdin.on('error', () => {});
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(0, 4096); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const message = JSON.stringify(windowsInspectionSource) + '\n' + JSON.stringify({ operation, ...payload }) + '\n';
  if (authorize) child.stdin.write(message);
  else child.stdin.end(message);
  let deleteWorker;
  const authorizeRequest = async (phase, request) => {
    if (operation !== 'delete' || !['stage', 'commit'].includes(phase)) return authorize(phase, request);
    if (deleteWorker === undefined) deleteWorker = await identifyDeleteWorker(child, executable, args, payload.target);
    if (!deleteWorker) return authorize(phase, request);
    // Only this request may disregard the process holding its deletion transaction.
    const proof = {};
    authorizingWorkers.set(proof, deleteWorker);
    try {
      return await authorize(phase, request, proof);
    } finally {
      authorizingWorkers.delete(proof);
    }
  };
  const finish = async response => {
    if (!(await lines.next()).done || await done !== 0 || response.done) {
      throw refusal(spawnError?.message ?? (diagnostics.trim() || 'The native ZIP operation failed'));
    }
    return JSON.parse(response.value);
  };
  try {
    let response = await lines.next();
    while (!response.done && JSON.parse(response.value)?.ready === true) {
      if (!authorize) throw refusal('Unexpected native authorization request');
      const message = JSON.parse(response.value), { phase } = message;
      if (phase === 'commit' && commitScope) return await commitScope(async () => {
        const authorized = await authorizeRequest(phase, message);
        child.stdin.write(authorized ? 'delete\n' : operation === 'restore-publication' ? 'rollback\n' : 'skip\n');
        return finish(await lines.next());
      });
      const authorized = await authorizeRequest(phase, message);
      child.stdin.write(authorized ? 'delete\n' : operation === 'restore-publication' && phase === 'commit' ? 'rollback\n' : 'skip\n');
      response = await lines.next();
    }
    return await finish(response);
  } finally {
    child.stdin.end();
    await done;
  }
}

export function archiveName(value) {
  if (typeof value !== 'string' || !value || value.length >= 32700 ||
    value.split('/').some(part => !part || part.length > 255 || part === '.' || part === '..' ||
      /[\\<>:"|?*\x00-\x1f]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw refusal('An archive entry has an unsafe name');
  }
  return value;
}

// A streaming, create-only backup sink. The native process keeps the complete
// plain directory chain and output handle pinned until the last bounded chunk.
export async function openBackupFile({ directory, file, maximumBytes, directoryIdentity }) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(maximumBytes) || maximumBytes < 0) throw refusal('Invalid native backup write');
  archiveName(file);
  const system = absolutePath(process.env.SystemRoot || 'C:\\Windows');
  const child = spawn(path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', workerFile],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal: AbortSignal.timeout(40 * 60 * 1000) });
  child.stderr.on('data', () => {});
  child.on('error', () => {}); child.stdin.on('error', () => {});
  const done = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = value => new Promise((resolve, reject) => child.stdin.write(value + '\n', error => error ? reject(refusal('Native backup write failed')) : resolve()));
  await send(JSON.stringify(windowsInspectionSource));
  await send(JSON.stringify({ operation: 'backup-write', target: assertNarrowRoot(directory), file, maximumBytes, targetIdentity: directoryIdentity }));
  const ready = await lines.next();
  if (ready.done || JSON.parse(ready.value).phase !== 'write') {
    child.stdin.end(); await done; throw refusal('The backup output cannot be created safely');
  }
  let closed = false;
  return {
    async write(bytes) {
      if (closed) throw refusal('The backup sink is closed');
      for (let offset = 0; offset < bytes.length; offset += 65536) await send(bytes.subarray(offset, offset + 65536).toString('base64'));
    },
    async close() {
      if (closed) return; closed = true;
      try {
        await send('end'); child.stdin.end();
        const response = await lines.next(), extra = await lines.next();
        if (response.done || !extra.done || await done !== 0 || JSON.parse(response.value).written !== maximumBytes) {
          throw refusal('The native backup output is incomplete');
        }
      } finally { child.stdin.end(); await done; }
    },
    async abort() {
      if (closed) return; closed = true;
      child.stdin.end(); await done;
    },
  };
}

function zipPath(file) {
  const result = assertNarrowRoot(file);
  if (!result.toLowerCase().endsWith('.zip')) throw refusal('A ZIP path is required');
  return result;
}

export async function createVerifiedArchive({ source, files, destination, maximumBytes }) {
  source = assertNarrowRoot(source);
  destination = zipPath(destination);
  if (relativeWithin(source, destination) !== null) throw refusal('An archive cannot be written inside its source');
  if (!Array.isArray(files) || !files.length) throw refusal('An explicit list of ordinary files is required');
  const checked = files.map(archiveName);
  if (new Set(checked.map(name => name.toLowerCase())).size !== checked.length) {
    throw refusal('The archive lists a file more than once');
  }
  return nativeArchiveOperation('publish', { destination, publicRequest: true, groups: [{ source, files: checked, maximumBytes }] });
}

export async function verifyArchive(file) {
  return nativeArchiveOperation('verify', { file: zipPath(file) });
}

export async function extractVerifiedArchive(file, destination, owner = {}) {
  const result=await nativeArchiveOperation('extract', {file:zipPath(file),destination:assertNarrowRoot(destination),target:owner.target,targetIdentity:owner.targetIdentity});
  return result.archive?{...result.archive,ownedEntries:result.ownedEntries}:result;
}

export async function readGuardedRecords(files, pinnedTarget = null) {
  if (!files.length) return new Map();
  const rows = await nativeArchiveOperation('read', { records: files.map(absolutePath), target: pinnedTarget });
  if (!Array.isArray(rows) || rows.length !== files.length) throw refusal('An incomplete set of guarded records was returned');
  return new Map(rows.map(row => [row.path, row.bytes === null ? null : Buffer.from(row.bytes, 'base64')]));
}

export async function catalogArchiveGroups(groups) {
  return nativeArchiveOperation('catalog', { groups });
}

export async function publishEvidenceArchive({
  groups, destination, references, omittedJunctions, baseline = false, targetFingerprint, targetIdentity, publicationTarget, generated,
}) {
  const source = publicationTarget ?? (baseline ? groups?.[0]?.source : undefined);
  return nativeArchiveOperation(baseline ? 'publish-base' : 'publish', {
    groups, destination: zipPath(destination), references, omittedJunctions, targetFingerprint, targetIdentity, generated,
    publicationTarget: source === undefined ? undefined : assertNarrowRoot(source),
  });
}

export async function measureArchiveTargets(files) {
  if (!files.length) return [];
  return nativeArchiveOperation('measure', { records: files.map(assertNarrowRoot) });
}

export async function deleteArchivedTarget({ archive, target, targetFingerprint, targetIdentity, resume, managedProofSha256 }, authorize, commitScope) {
  if (!validDigest(archive.sha256) || !validDigest(targetFingerprint) || typeof targetIdentity !== 'string') {
    throw refusal('A verified archive and planned target are required');
  }
  return nativeArchiveOperation('delete', {
    file: zipPath(archive.path), archiveSha256: archive.sha256, target: assertNarrowRoot(target),
    targetIdentity, targetFingerprint, resume, managedProofSha256,
  }, authorize, commitScope);
}
// The native process holds the source until the final hash. Backpressure keeps
// only one bounded chunk in flight between the native guard and its caller.
export async function openGuardedBackupFile(file, expectedSha256, { chunkBytes = 65536 } = {}) {
  if (!validDigest(expectedSha256) || !Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 65536 || process.platform !== 'win32') throw refusal('Invalid guarded backup stream');
  const system = absolutePath(process.env.SystemRoot || 'C:\\Windows');
  const child = spawn(path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', workerFile],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal: AbortSignal.timeout(40 * 60 * 1000) });
  child.on('error', () => {}); child.stdin.on('error', () => {}); child.stderr.resume();
  const done = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write(JSON.stringify(windowsInspectionSource) + '\n' + JSON.stringify({ operation: 'backup-stream', file: absolutePath(file), archiveSha256: expectedSha256, maximumBytes: chunkBytes }) + '\n');
  const dispose = async () => { child.stdin.end(); await done; };
  try {
    const first = await lines.next();
    if (first.done || JSON.parse(first.value).phase !== 'read') throw refusal('Backup source stream cannot be held safely');
  } catch (error) { await dispose(); throw error; }
  async function* read() {
    const digest = createHash('sha256');
    let bytes = 0, result;
    try {
      for (;;) {
        child.stdin.write('next\n');
        const row = await lines.next();
        if (row.done) throw refusal('Backup stream ended early');
        const value = JSON.parse(row.value);
        if (typeof value.chunk !== 'string') { result = value; break; }
        const chunk = Buffer.from(value.chunk, 'base64');
        if (!chunk.length || chunk.length > chunkBytes) throw refusal('Backup stream chunk exceeds its bound');
        digest.update(chunk);
        bytes += chunk.length;
        yield chunk;
      }
      child.stdin.end();
      if (!(await lines.next()).done || await done !== 0 || result.sha256 !== expectedSha256 || result.bytes !== bytes ||
          digest.digest('hex') !== expectedSha256) throw refusal('Backup stream did not finish with the expected bytes');
    } finally { await dispose(); }
  }
  return { stream: read(), dispose };
}

export async function readGuardedBackupFile(file, expectedSha256, options) {
  const input = await openGuardedBackupFile(file, expectedSha256, options);
  const chunks = [];
  for await (const chunk of input.stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
