import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { archiveName, catalogArchiveGroups, deleteArchivedTarget, measureArchiveTargets, nativeArchiveOperation,
  openBackupFile, openGuardedBackupFile, publishEvidenceArchive, readGuardedRecords, verifyArchive } from './archive.mjs';
import { inheritedMaintenanceLease, probePaths, requireHeldLease, requirePlainPath, resolveMaintenanceHome,
  withLifecycleLock, withReservationGate } from './guard.mjs';
import { guardedJson, writeRecords } from './lifecycle.mjs';
import { absolutePath, maintenancePolicy, pathInMaintenanceHome, pathKey, refusal, relativeWithin } from './policy.mjs';
import { resolveVerifiedRelease } from './release.mjs';
import { runLifecycle } from './storage.mjs';
import { backupHash, canonical, captureBackupSnapshot, initialStorageTraffic, parsePageSize, publicTables,
  snapshotFingerprint, strongStorageETag } from '../local-system-backup.mjs';
import { maintainAvailableRestore, resolveBackupInput } from '../local-system-restore.mjs';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validId = value => typeof value === 'string' && /^point-[a-f0-9-]{36}$/.test(value);
const reasons = new Set(['routine', 'before-data-change', 'before-schema-change']);
const format = 'backup-v2+zip-v1';
// Agreed fallback: thirty elapsed days; no active dates are inferred.
// Rotation and the post-availability restore route use this exact freshness rule.
export function restoreDue({now=new Date().toISOString(),lastVerified,schemaHash,format:expectedFormat}={}) {
  const proof=lastVerified?.proof??lastVerified;
  const elapsed=Date.parse(now)-Date.parse(proof?.at);
  return !(proof?.passed===true&&proof.status==='passed'&&proof.schemaHash===schemaHash&&proof.format===expectedFormat&&
    Number.isFinite(elapsed)&&elapsed>=0&&elapsed<30*86400000);
}
const iso = value => { const date = new Date(value); if (!Number.isFinite(+date)) throw refusal('Invalid backup date'); return date.toISOString(); };
const localDay = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso(value)));
const when = value => typeof value === 'string' ? value : value?.at;

export function fullStorageVerificationDue({ now = new Date().toISOString(), reason = 'routine', lastFull } = {}) {
  const last = Date.parse(when(lastFull));
  if (reason !== 'routine' || !Number.isFinite(last) || last > Date.parse(now)) return true;
  const midnight = value => Date.parse(localDay(value) + 'T00:00:00Z');
  return midnight(now) - midnight(last) >= 7 * 86400000;
}

const objectKey = ({ bucket, key }) => canonical([bucket, key]);
const validSourceProject = value => typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value);
function storageObjectVersions(manifest) {
  const metadata = manifest.storageVersions;
  if (metadata === undefined) return null;
  if (!validSourceProject(metadata?.project) || !Array.isArray(metadata.objects) ||
      metadata.objects.length !== manifest.objects.length) throw refusal('Invalid backup Storage version coverage');
  const versions = new Map();
  for (const row of metadata.objects) {
    if (typeof row?.bucket !== 'string' || typeof row.key !== 'string' ||
        row.version !== null && (typeof row.version !== 'string' || !row.version.trim()) ||
        row.etag != null && (row.version === null || !strongStorageETag(row.etag)) ||
        versions.has(objectKey(row))) throw refusal('Invalid backup Storage version');
    versions.set(objectKey(row), { version: row.version, etag: row.etag ?? null });
  }
  if (manifest.objects.some(row => !versions.has(objectKey(row)))) throw refusal('Invalid backup Storage version coverage');
  return versions;
}

export function backupDue({ now = new Date().toISOString(), lastAttempt, lastComplete, reason = 'routine', schemaHash } = {}) {
  if (!reasons.has(reason)) throw refusal('Invalid backup reason');
  iso(now);
  if (reason !== 'routine') return { due: true, reason };
  const previous = when(lastAttempt) ?? when(lastComplete);
  if (previous && localDay(previous) >= localDay(now)) return { due: false, reason: 'routine-already-attempted-today' };
  return { due: true, reason: schemaHash && lastComplete?.schemaHash !== schemaHash ? 'schema-changed' : 'routine-due' };
}

export function selectBackupRetention(backups, now = new Date().toISOString()) {
  iso(now);
  const keep = new Set(), slots = { daily: [], weekly: [], monthly: [] };
  const complete = backups.filter(point => {
    if (point.archiveUnavailable || point.archiveRemoved) { keep.add(point.id); return false; }
    if (point.legacy !== false || !point.complete || point.pinned || point.restorePins?.length || point.restored || point.lastRestored ||
        !Number.isFinite(Date.parse(point.at)) || Date.parse(point.at) > Date.parse(now)) keep.add(point.id);
    return point.legacy === false && point.complete && Date.parse(point.at) <= Date.parse(now);
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
  const period = (point, kind) => {
    const day = localDay(point.at);
    if (kind === 'daily') return day;
    if (kind === 'monthly') return day.slice(0, 7);
    const date = new Date(day + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    return date.toISOString().slice(0, 10);
  };
  for (const [kind, limit] of [['daily', 7], ['weekly', 4], ['monthly', 6]]) {
    const periods = new Set();
    for (const point of complete) {
      const key = period(point, kind);
      if (periods.has(key)) continue;
      periods.add(key); slots[kind].push(point.id); keep.add(point.id);
      if (periods.size === limit) break;
    }
  }
  return { keep: [...keep], eligible: backups.filter(p => !keep.has(p.id)).map(p => p.id), slots };
}

async function smallJson(file, max = 16 * 1024 ** 2) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > max) throw refusal('Invalid backup metadata file');
  const bytes = (await readGuardedRecords([file])).get(file);
  if (!bytes || bytes.length > max) throw refusal('Backup metadata is missing');
  return { bytes, value: JSON.parse(bytes.toString('utf8')) };
}


export async function verifyBackupBytes(input) {
  const directory = path.resolve(typeof input === 'string' ? input : input.directory);
  await requirePlainPath(directory);
  if ((await probePaths([path.join(directory, 'incomplete-manifest.json')]))[0] !== 'missing') throw refusal('The backup is explicitly incomplete');
  const [before] = await measureArchiveTargets([directory]);
  if (!validHash(before?.fingerprint)) throw refusal('Backup tree bytes cannot be verified');
  const { bytes: manifestBytes, value: manifest } = await smallJson(path.join(directory, 'manifest.json'));
  if (manifest.version !== 2 || !Array.isArray(manifest.errors) || manifest.errors.length ||
      !Array.isArray(manifest.tables) || !Array.isArray(manifest.objects) || !Array.isArray(manifest.buckets)) throw refusal('The backup is incomplete or unsupported');
  storageObjectVersions(manifest);
  const { bytes: schemaBytes, value: schema } = await smallJson(path.join(directory, 'schema.json'));
  if (backupHash(schemaBytes) !== manifest.schemaSha256) throw refusal('Schema bytes differ');
  const expectedTables = publicTables(schema);
  if (canonical(expectedTables) !== canonical(manifest.tables.map(t => ({ name: t.name, primaryKey: t.primaryKey })))) throw refusal('Incomplete or duplicate table coverage');
  if (manifest.buckets.some(b => typeof b.id !== 'string') || new Set(manifest.buckets.map(b => b.id)).size !== manifest.buckets.length) throw refusal('Invalid bucket coverage');
  const files = [{ file: 'schema.json', size: schemaBytes.length, sha256: backupHash(schemaBytes) }], names = new Set(['schema.json', 'manifest.json']), keys = new Set();
  const actualFiles = new Map((await nativeArchiveOperation('backup-files', {
    records: [...manifest.tables, ...manifest.objects].map(row => path.join(directory, archiveName(row.file))),
  })).map(entry => [pathKey(entry.path), entry]));
  const counts = new Map((await nativeArchiveOperation('backup-table-counts', {
    records: manifest.tables.map(table => path.join(directory, archiveName(table.file))),
  })).map(row => [pathKey(row.path), row.count]));
  for (const [kind, rows] of [['table', manifest.tables], ['object', manifest.objects]]) for (const row of rows) {
    const name = archiveName(row.file);
    if (names.has(name.toLowerCase()) || !validHash(row.sha256)) throw refusal('Duplicate or invalid backup file');
    if (kind === 'table' && name !== 'tables/' + row.name + '.json') throw refusal('Invalid table file');
    if (kind === 'object') {
      const key = canonical([row.bucket, row.key]);
      if (keys.has(key) || !manifest.buckets.some(b => b.id === row.bucket) || typeof row.key !== 'string' || !row.key ||
          name !== 'objects/' + backupHash(row.bucket + '\0' + row.key)) throw refusal('Invalid object coverage');
      keys.add(key);
    }
    names.add(name.toLowerCase());
    const checked = actualFiles.get(pathKey(path.join(directory, name)));
    if (!checked || checked.sha256 !== row.sha256 || row.size !== undefined && checked.size !== row.size ||
        kind === 'object' && checked.size !== row.metadata?.metadata?.size || kind === 'table' && counts.get(pathKey(path.join(directory, name))) !== row.count) throw refusal('Backup file hash, bytes or count differ');
    files.push({ file: name, size: checked.size, sha256: checked.sha256 });
  }
  const { groups: [catalog] } = await catalogArchiveGroups([{ source: directory }]);
  if (catalog.files.length !== names.size || catalog.files.some(name => !names.has(name.toLowerCase())) ||
      catalog.directories.some(name => !['tables', 'objects'].includes(name))) throw refusal('Unmanifested backup bytes');
  const [after] = await measureArchiveTargets([directory]);
  if (after?.fingerprint !== before.fingerprint || after.identity !== before.identity) throw refusal('Backup bytes changed during verification');
  return { contentFingerprint: snapshotFingerprint(manifest, files), files, bytes: files.reduce((sum, f) => sum + f.size, 0),
    schemaHash: manifest.schemaSha256, manifest, tree: after, ownedEntries: treeEntries(catalog, [...files,
      { file: 'manifest.json', size: manifestBytes.length, sha256: backupHash(manifestBytes) }]) };
}

// B2 must persist exact byte-backed restore evidence. A status-only/legacy proof
// never enables deletion, nor does a proof for an older schema or different point.
export function rotationEvidenceMatches(proof, point, now, home) {
  let slot=false;
  try{const file=absolutePath(point.archive.path),root=home??path.dirname(path.dirname(path.dirname(file)));
    slot=pathKey(file)===pathKey(path.join(root,'backups','archives',point.id+'.zip'));
  }catch{/* Older records remain history; they require a new exact restore. */}
  return Boolean(slot && point?.archive?.format === 'zip-v1' && validHash(point.archive.sha256) && validHash(point.archive.contentFingerprint) && validHash(point.archive.metadataSha256) &&
    proof?.sourceArchiveSha256===point.archive.sha256 && proof?.sourceArchiveFingerprint===point.archive.contentFingerprint && proof?.sourceSidecarSha256===point.archive.metadataSha256 && proof?.version === 1 && proof.passed === true && proof.status === 'passed' &&
    validId(proof.backupId) && proof.backupId === point.id && proof.backupFingerprint === point.contentFingerprint &&
    validHash(proof.backupFingerprint) && proof.schemaHash === point.schemaHash && validHash(proof.schemaHash) &&
    proof.format === format && point.format === format && Number.isFinite(Date.parse(proof.at)) &&
    !restoreDue({now,lastVerified:proof,schemaHash:point.schemaHash,format:point.format}) &&
    ['tables', 'storage', 'schema', 'permissions'].every(check => proof.checks?.[check] === true) &&
    Number.isSafeInteger(proof.counts?.tables) && proof.counts.tables === point.counts?.tables &&
    Number.isSafeInteger(proof.counts?.objects) && proof.counts.objects === point.counts?.objects);
}

const indexFile = home => path.join(home, 'maintenance-state', 'backup-index.json');
const revisions = new WeakMap();
async function loadIndex(home) {
  const file = indexFile(home), [state] = await probePaths([file]);
  if (state === 'missing') {
    const empty = { version: 1, points: [], lastAttempt: null, lastComplete: null, lastVerified: null };
    revisions.set(empty, canonical(empty)); return empty;
  }
  if (state !== 'plain') throw refusal('Backup index is unsafe');
  const index = await guardedJson(file);
  if (index.version !== 1 || !Array.isArray(index.points) || new Set(index.points.map(p => p.id)).size !== index.points.length) throw refusal('Backup index is invalid');
  for (const point of index.points) if (point.legacy === false && !validId(point.id)) throw refusal('Invalid managed backup identity');
  revisions.set(index, canonical(index)); return index;
}
async function saveIndexHeld(home, index) {
  const fresh = await loadIndex(home);
  if (canonical(fresh) !== revisions.get(index)) throw Object.assign(Error('The backup index changed before publication'), { code: 'BUSY' });
  await writeRecords([{ path: indexFile(home), value: index, overwrite: true }]);
  revisions.set(index, canonical(index));
}
async function saveIndex(home, lease, index) {
  return withReservationGate(home, lease, () => saveIndexHeld(home, index));
}
// B2 proof/index writers use this same short gate and mutate a freshly loaded
// index. Prepare/verify large evidence outside it; publish evidence + reference
// together inside the callback. Never call this while already holding the gate.
export async function updateBackupIndex(home, lease, update) {
  home = await requireHeldLease(home, lease);
  return withReservationGate(home, lease, async () => {
    const index = await loadIndex(home);
    const result = await update(index);
    await saveIndexHeld(home, index);
    return result;
  });
}
async function legacyPoints(home, index) {
  const root = path.join(home, 'backups');
  const names = await nativeArchiveOperation('list', { target: root });
  for (const file of names) {
    const name = path.basename(file);
    if (name === 'archives' || index.points.some(p => p.originalName === name || p.id === name)) continue;
    index.points.push({ id: 'legacy-' + backupHash(name), originalName: name, legacy: true, complete: false, protected: true,
      aliases: [{ name, at: null }] });
  }
}
export async function backupStatus({ home } = {}) {
  home = await resolveMaintenanceHome({ explicitHome: home });
  const index = await loadIndex(home);
  return { ...index, due: backupDue({ lastAttempt: index.lastAttempt, lastComplete: index.lastComplete }).due };
}

async function verifiedClient({ home, releaseId, schemaPath, envPath }) {
  const binding = await resolveVerifiedRelease({ home, releaseId });
  const { parse } = binding.require('dotenv'), { createClient } = binding.require('@supabase/supabase-js');
  const config = envPath ?? path.join(home, 'config', 'system.env');
  const envBytes = (await readGuardedRecords([path.resolve(config)])).get(path.resolve(config));
  if (!envBytes) throw refusal('Backup configuration is missing');
  const env = { ...process.env, ...parse(envBytes) };
  const url = new URL(env.NEXT_PUBLIC_SUPABASE_URL);
  let observeDownload;
  const client = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { async fetch(input, options) {
      const request = new URL(input instanceof Request ? input.url : input);
      const storage = request.origin === url.origin && request.pathname.startsWith('/storage/v1/');
      const method = options?.method ?? (input instanceof Request ? input.method : 'GET');
      const response = await fetch(input, { ...options, ...(storage ? { cache: 'no-store' } : {}),
        signal: AbortSignal.timeout(90000) });
      if (storage && method === 'GET' && observeDownload && response.url && new URL(response.url).origin === url.origin) {
        observeDownload(response.headers.get('etag'));
      }
      return response;
    } },
  });
  const source = path.resolve(schemaPath ?? path.join(binding.release.root, 'ops', 'backup-schema.json'));
  const bytes = (await readGuardedRecords([source])).get(source);
  if (!bytes) throw refusal('Versioned backup schema metadata is missing');
  if (schemaPath === undefined && !binding.release.files.some(file =>
    file.path.replaceAll('\\', '/') === 'ops/backup-schema.json' && file.sha256 === backupHash(bytes))) {
    throw refusal('The default backup schema differs from the verified release');
  }
  const sourceProject = url.protocol === 'https:' ? /^([a-z0-9-]+)\.supabase\.co$/.exec(url.hostname)?.[1] : undefined;
  return { client, schemaBytes: bytes, sourceProject, watchDownloadETag() {
    let etag;
    observeDownload = value => { etag = value; };
    return () => { observeDownload = undefined; return etag; };
  },
    provenance: { releaseId: binding.release.id, schemaSource: source, schemaSha256: backupHash(bytes) } };
}

async function freshBudget(home, bytes, getFreeBytes) {
  const data = getFreeBytes ? null : await fs.statfs(home, { bigint: true });
  const free = getFreeBytes ? await getFreeBytes(home) : Number(data.bavail * data.bsize);
  if (!Number.isSafeInteger(free) || free - bytes < maintenancePolicy.minimumFreeBytes) throw Object.assign(Error('Insufficient verified disk space for backup'), { code: 'LOW_DISK' });
}
async function materializationSink(directory, expected, getFreeBytes, { existing = new Set(), identity, progress = () => {} } = {}) {
  const limits = new Map(expected.files.map(f => [f.file, f.size]));
  return async file => {
    archiveName(file);
    if (!limits.has(file)) throw refusal('Unplanned backup file');
    if (existing.has(file)) return null; // The fresh pass still hashes these source bytes.
    progress({ phase: 'file-create' });
    const output = await openBackupFile({ directory, file, maximumBytes: limits.get(file), directoryIdentity: identity }); let written = 0;
    return { async write(bytes) { written += bytes.length;
      progress({ phase: 'file-write' });
      if (written > limits.get(file)) throw refusal('Backup grew beyond the admitted snapshot');
      await freshBudget(directory, bytes.length, getFreeBytes); await output.write(bytes); },
    close: () => { progress({ phase: 'file-flush' }); return output.close(); }, abort: () => output.abort() };
  };
}

async function localObject(directory, expected, request, staged = false) {
  if (!expected || expected.version !== request.version || expected.etag !== request.etag || expected.id !== request.id ||
      expected.size !== request.size || expected.file !== request.file) return null;
  const file = path.join(directory, archiveName(expected.file));
  try {
    return { ...await openGuardedBackupFile(file, expected.sha256), sha256: expected.sha256, staged };
  } catch { return null; }
}

const storageScratchRoot = home => path.join(home, 'maintenance-state', 'restore-scratch');
const storageStagePath = home => path.join(storageScratchRoot(home), 'restore-00000000-0000-4000-8000-000000000001');
async function updateStorageScratch(home, lease, index, changes) {
  const before = index.storageStage;
  const detail = { ...before, ...changes };
  delete detail.version;
  for (const key of Object.keys(detail)) if (detail[key] === undefined) delete detail[key];
  if (Object.keys(detail).length) index.storageStage = { version: 1, ...detail };
  else delete index.storageStage;
  try { await saveIndex(home, lease, index); }
  catch (error) {
    if (before) index.storageStage = before;
    else delete index.storageStage;
    throw error;
  }
}
async function removeStorageStage(home, stage) {
  if (stage?.version !== 1 || stage.directory !== storageStagePath(home) ||
      typeof stage.identity !== 'string' || !Array.isArray(stage.entries)) throw refusal('Storage staging ownership is unknown');
  const removed = await nativeArchiveOperation('restore-scratch-delete', { target: stage.directory,
    destination: storageScratchRoot(home), targetIdentity: stage.identity, ownedEntries: stage.entries }, async () => true);
  if (removed.status !== 'completed') throw refusal('Owned backup staging cleanup failed');
}
async function recoverStorageScratch(home, index, updateScratch) {
  let record = index.storageStage;
  const directory = storageStagePath(home);
  if (record && record.version !== 1) return false;
  if (record?.extractionPending) {
    const extraction = record.extractionPending;
    if (typeof extraction !== 'string' || extraction === directory || path.dirname(extraction) !== storageScratchRoot(home) ||
        !/^restore-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(path.basename(extraction)) ||
        (await probePaths([extraction]))[0] !== 'missing') return false;
    await updateScratch({ extractionPending: undefined });
    record = index.storageStage;
  }
  if (record && record.directory !== directory) return false;
  const [state] = await probePaths([directory]);
  if (state !== 'missing') {
    if (state !== 'plain' || !record) return false;
    try { await removeStorageStage(home, record); }
    catch { return false; }
  }
  if (record) await updateScratch({ directory: undefined, identity: undefined, entries: undefined });
  return true;
}
async function openStorageStage(home, updateScratch, admitBytes, getFreeBytes) {
  const root = storageScratchRoot(home), directory = storageStagePath(home);
  await updateScratch({ directory });
  await nativeArchiveOperation('ensure-directories', { records: [root] });
  const { identity } = await nativeArchiveOperation('restore-scratch-create', { target: directory, destination: root });
  const entries = [{ path: 'artifact', directory: true, size: 0, sha256: null }];
  const objects = new Map();
  let admitted = 0;
  const persist = () => updateScratch({ directory, identity, entries: [...entries] });
  try {
    await persist();
    await nativeArchiveOperation('restore-scratch-objects', { target: directory, targetIdentity: identity });
    entries.push({ path: 'artifact/objects', directory: true, size: 0, sha256: null });
    await persist();
  } catch (error) {
    await dispose();
    throw error;
  }
  async function dispose() {
    await removeStorageStage(home, { version: 1, directory, identity, entries });
    await updateScratch({ directory: undefined, identity: undefined, entries: undefined });
  }
  return {
    read: request => localObject(directory, objects.get(objectKey(request)), request, true),
    dispose,
    async write(request) {
      const { file, size } = request;
      admitted += size;
      await admitBytes(admitted);
      await freshBudget(home, size, getFreeBytes);
      const output = await openBackupFile({ directory, file, maximumBytes: size, directoryIdentity: identity });
      const digest = createHash('sha256');
      let written = 0;
      async function admitPartial() {
        const [row] = await nativeArchiveOperation('backup-files', { records: [path.join(directory, file)] });
        const sha256 = digest.digest('hex');
        if (row?.size !== written || row.sha256 !== sha256) throw refusal('Interrupted Storage staging bytes cannot be attributed');
        entries.push({ path: 'artifact/' + file, directory: false, size: written, sha256 });
        await persist();
      }
      return {
        async write(bytes) {
          await freshBudget(home, bytes.length, getFreeBytes);
          await output.write(bytes);
          digest.update(bytes);
          written += bytes.length;
        },
        async close() {
          try { await output.close(); }
          catch (error) {
            try { await admitPartial(); }
            catch (cleanup) { (error.cleanupFailures ??= []).push({ operation: 'cleanup', code: cleanup.code ?? 'FAILED' }); }
            throw error;
          }
          const sha256 = digest.digest('hex');
          entries.push({ path: 'artifact/' + file, directory: false, size, sha256 });
          await persist();
          objects.set(objectKey(request), { ...request, sha256 });
        },
        async abort() { await output.abort(); await admitPartial(); },
      };
    },
  };
}

const incompleteFailure = () => Object.assign(Error('The incomplete backup remains protected; use its exact ID to resume or preserve it'), { code: 'INCOMPLETE_BACKUP' });
function treeEntries(catalog, files) {
  return [{ path: 'artifact', directory: true, size: 0 },
    ...catalog.directories.map(name => ({ path: 'artifact/' + archiveName(name), directory: true, size: 0 })),
    ...files.map(row => ({ path: 'artifact/' + archiveName(row.file), directory: false, size: row.size, sha256: row.sha256 }))];
}
function pendingDirectory(point) {
  const trace = point.materialization;
  return trace?.version === 1 && trace.state === 'directory-pending' && !point.directoryIdentity &&
    validId('point-' + trace.nonce) && trace.at === point.at && trace.schemaHash === point.schemaHash &&
    trace.contentFingerprint === point.contentFingerprint;
}
async function initializePoint(home, lease, index, point, { resume = false, progress = () => {} } = {}) {
  if (!pendingDirectory(point)) throw incompleteFailure();
  managedDirectory(home, point);
  progress({ phase: 'file-create', completedFiles: 0, completedBytes: 0 });
  const outcome = await nativeArchiveOperation('backup-initialize', { target: home, destination: point.id,
    outputTarget: point.directory, file: point.originalName, resume }, async (phase, message) => {
    if (phase !== 'commit' || typeof message.identity !== 'string') throw incompleteFailure();
    const trace = point.materialization;
    point.directoryIdentity = message.identity; point.materialization = { ...trace, state: 'ready' };
    progress({ phase: 'index-publication' });
    try { await saveIndexHeld(home, index); }
    catch (error) { delete point.directoryIdentity; point.materialization = trace; throw error; }
    return true;
  }, run => withReservationGate(home, lease, run));
  if (outcome.status !== 'completed' || outcome.identity !== point.directoryIdentity) throw incompleteFailure();
}
async function holdPointPublication(home, lease, point, checked, publish, { writes = [], proofData, progress = () => {} } = {}) {
  const outcome = await nativeArchiveOperation('backup-publication', { target: home, destination: point.id,
    file: point.originalName, outputTarget: managedDirectory(home, point), outputIdentity: checked.tree.identity,
    targetFingerprint: checked.tree.fingerprint, ownedEntries: checked.ownedEntries, writes, proofData,
    ...(proofData === undefined ? { archiveSha256: point.archive?.sha256, archiveMetadataSha256: point.archive?.metadataSha256,
      archiveContentFingerprint: point.archive?.contentFingerprint } : {}) }, async (phase, message) => {
    if (phase === 'proof-create') { progress({ phase: 'proof-create' }); return true; }
    if (phase !== 'commit' || proofData !== undefined && message.proofSha256 !== backupHash(Buffer.from(proofData))) throw incompleteFailure();
    progress({ phase: 'index-publication' });
    await publish(); return true;
  }, run => withReservationGate(home, lease, run));
  if (outcome.status !== 'completed') throw incompleteFailure();
}
function managedDirectory(home, point) {
  if (!point?.directory || !validId(point.id) || pathKey(path.dirname(point.directory)) !== pathKey(path.join(home, 'backups')) ||
      path.basename(point.directory) !== point.originalName) throw incompleteFailure();
  return point.directory;
}
async function measuredIncomplete(home, point) {
  const directory = managedDirectory(home, point), [tree] = await measureArchiveTargets([directory]);
  if (!validHash(tree?.fingerprint) || typeof tree.identity !== 'string' ||
      point.directoryIdentity && point.directoryIdentity !== tree.identity) throw incompleteFailure();
  return tree;
}
async function resumeFiles(home, point, snapshot) {
  if (point.schemaHash !== snapshot.manifest.schemaSha256 || point.contentFingerprint !== snapshot.contentFingerprint) throw incompleteFailure();
  const before = await measuredIncomplete(home, point);
  const { groups: [catalog], omittedJunctions } = await catalogArchiveGroups([{ source: point.directory }]);
  if (omittedJunctions.length || canonical([...catalog.directories].sort()) !== canonical(['objects', 'tables'])) throw incompleteFailure();
  const expected = new Map(snapshot.files.map(row => [row.file, row]));
  const manifestBytes = Buffer.from(JSON.stringify(snapshot.manifest, null, 2) + '\n');
  expected.set('manifest.json', { size: manifestBytes.length, sha256: backupHash(manifestBytes) });
  // A legacy diagnostic marker stays intact; explicit preserving-close is its recovery route.
  if (catalog.files.some(name => !expected.has(name))) throw incompleteFailure();
  const rows = await nativeArchiveOperation('backup-files', { records: catalog.files.map(name => path.join(point.directory, name)) });
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], want = expected.get(catalog.files[i]);
    if (row.size !== want.size || row.sha256 !== want.sha256) throw incompleteFailure();
  }
  const after = await measuredIncomplete(home, point);
  if (before.fingerprint !== after.fingerprint || before.identity !== after.identity) throw incompleteFailure();
  return { existing: new Set(catalog.files), identity: after.identity };
}
async function preserveIncomplete(home, lease, index, id, now, progress) {
  const active = index.points.filter(p => p.legacy === false && !p.complete && p.recovery?.status !== 'closed-preserved');
  if (active.length !== 1 || active[0].id !== id) throw incompleteFailure();
  const point = active[0];
  if (pendingDirectory(point) && (await probePaths([managedDirectory(home, point)]))[0] === 'missing')
    await initializePoint(home, lease, index, point, { resume: true, progress });
  progress({ phase: 'preserve-verify' });
  const tree = await measuredIncomplete(home, point);
  const { groups: [catalog], omittedJunctions } = await catalogArchiveGroups([{ source: point.directory }]);
  if (omittedJunctions.length) throw incompleteFailure();
  const rows = await nativeArchiveOperation('backup-files', { records: catalog.files.map(name => path.join(point.directory, name)) });
  const ownedEntries = treeEntries(catalog, rows.map((row, i) => ({ file: catalog.files[i], size: row.size, sha256: row.sha256 })));
  const evidencePath = path.join(home, 'maintenance-state', 'backup-failures', id + '-preserved-' + randomUUID() + '.json');
  await nativeArchiveOperation('ensure-directories', { records: [path.dirname(evidencePath)] });
  const proof = { version: 1, id, at: now, status: 'closed-preserved', complete: false, directory: point.directory,
    scope: 'verified-existing-set', laterEntries: 'protected-unexamined', identity: tree.identity,
    verifiedSetFingerprint: tree.fingerprint, verifiedFiles: tree.files, verifiedBytes: tree.bytes, verifiedEntries: ownedEntries,
    sourceFingerprint: point.contentFingerprint, schemaHash: point.schemaHash, reason: point.reason };
  const proofData = JSON.stringify(proof, null, 2) + '\n';
  await holdPointPublication(home, lease, point, { tree, ownedEntries }, async () => {
    const previous = { recovery: point.recovery, protected: point.protected };
    point.recovery = { ...point.recovery, status: 'closed-preserved', at: now, evidencePath, evidenceSha256: backupHash(Buffer.from(proofData)) };
    point.protected = true;
    try { await saveIndexHeld(home, index); }
    catch (error) { Object.assign(point, previous); throw error; }
  }, { writes: [{ path: evidencePath, data: proofData, overwrite: false }], proofData, progress });
  return { version: 1, at: now, created: [], reused: [], archived: [], protected: [id], failed: [], preserved: [id] };
}

function safeFailure(error, progress) {
  const code = ['LOW_DISK', 'INCOMPLETE_BACKUP', 'BUSY', 'REFUSED', 'ENOENT', 'EACCES', 'EPERM'].includes(error.code) ? error.code : 'FAILED';
  const cause = code === 'LOW_DISK' ? 'INSUFFICIENT_SPACE' : code === 'INCOMPLETE_BACKUP' ? 'PROTECTED_INCOMPLETE' :
    ['source-read', 'table-read', 'storage-list', 'storage-download', 'storage-read', 'source-verify'].includes(progress.phase) ? 'SOURCE_READ_FAILED' :
    ['file-create', 'manifest-create', 'proof-create'].includes(progress.phase) ? 'FILE_CREATE_FAILED' :
    ['file-write', 'file-flush', 'manifest-write', 'manifest-flush'].includes(progress.phase) ? 'FILE_WRITE_FAILED' :
    progress.phase === 'index-publication' ? 'INDEX_PUBLICATION_FAILED' : progress.phase?.startsWith('archive') ? 'ARCHIVE_FAILED' : 'VERIFICATION_FAILED';
  return { code, cause, ...progress, ...(Number.isInteger(error.nativeCode) && error.nativeCode >= 0 && error.nativeCode <= 65535 ? { osCode: error.nativeCode } : {}) };
}

export async function maintainBackups({ home, lease, reason = 'routine', now = new Date().toISOString(),
  releaseId, pageSize, schemaPath, envPath, destination, reuse, resume, preserveIncomplete: preserveId, client, schemaBytes,
  sourceProject, watchDownloadETag, getFreeBytes } = {}) {
  if (!reasons.has(reason)) throw refusal('Invalid backup reason');
  pageSize = parsePageSize(pageSize); now = iso(now);
  home = await requireHeldLease(home, lease);
  if (resume && !validId(resume) || preserveId && !validId(preserveId) || resume && preserveId || (resume || preserveId) && destination) throw refusal('Invalid incomplete backup options');
  const options = { home, lease, event: 'backup', task: 'data-backup', cleanup: false, ...(getFreeBytes ? { getFreeBytes } : {}) };
  const reservation = await runLifecycle('backup', options);
  let passed = false, index, receipt, point, primaryFailure, stage, previousInput, closePreviousInput;
  const progressState = { phase: 'admission', completedFiles: 0, completedBytes: 0 };
  const progress = value => Object.assign(progressState, value);
  try {
    index = await loadIndex(home);
    if (preserveId) { receipt = await preserveIncomplete(home, lease, index, preserveId, now, progress); passed = true; return receipt; }
    if (await reconcileRemovalIntents(home, index, now)) await saveIndex(home, lease, index);
    await nativeArchiveOperation('ensure-directories', { records: [path.join(home, 'backups'), path.join(home, 'backups', 'archives')] });
    await legacyPoints(home, index);
    const active = index.points.filter(p => p.legacy === false && !p.complete && p.recovery?.status !== 'closed-preserved');
    if (resume && (active.length !== 1 || active[0].id !== resume)) throw incompleteFailure();
    const candidate = active.length === 1 ? active[0] : null;
    const due = resume ? { due: true } : backupDue({ now, lastAttempt: index.lastAttempt, lastComplete: index.lastComplete, reason });
    receipt = { version: 1, at: now, reason, due: due.due, created: [], reused: [], resumed: [], archived: [], protected: [], failed: [] };
    if (!due.due) { passed = true; return { ...receipt, previousComplete: index.lastComplete, protected: ['routine-already-attempted-today'] }; }
    index.lastAttempt = { at: now, reason, passed: false };
    progress({ phase: 'index-publication' });
    await saveIndex(home, lease, index);
    // One original attempt plus at most two bounded recovery admissions.
    if (active.length && (!candidate || (candidate.recovery?.attempts ?? 0) >= 2 || candidate.recovery?.status === 'needs-preserving-close')) throw incompleteFailure();
    if (candidate) {
      point = candidate;
      point.recovery = { ...point.recovery, attempts: (point.recovery?.attempts ?? 0) + 1, at: now, status: 'checking' };
      await saveIndex(home, lease, index);
    }
    const binding = client && schemaBytes ? { client, schemaBytes, sourceProject, watchDownloadETag, provenance: { synthetic: true } }
      : await verifiedClient({ home, releaseId, schemaPath, envPath });
    const previous = index.points.find(p => p.id === index.lastComplete?.id);
    let project = candidate
      ? candidate.storageProject
      : process.env.CONTRACTORSYSTEM_BACKUP_FRESH_STORAGE === '1' ? undefined : binding.sourceProject;
    if (project && (!validSourceProject(project) || project !== binding.sourceProject)) {
      throw refusal('The backup Storage project differs from the admitted source');
    }
    const updateScratch = changes => updateStorageScratch(home, lease, index, changes);
    let scratchAvailable = project && await recoverStorageScratch(home, index, updateScratch);
    if (project && !scratchAvailable) receipt.protected.push('storage-scratch-unresolved-full-read');
    closePreviousInput = async () => {
      if (!previousInput) return;
      await previousInput.dispose();
      previousInput = null;
      if (index.storageStage?.extractionPending) await updateScratch({ extractionPending: undefined });
    };
    const schemaHash = backupHash(binding.schemaBytes);
    const lastFull = index.lastFullStorage;
    const fullPoint = index.points.find(p => p.id === lastFull?.id);
    const confirmedFull = fullPoint?.complete && !fullPoint.archiveUnavailable && !fullPoint.archiveRemoved &&
      fullPoint.storageProject === project && lastFull.project === project && lastFull.schemaHash === schemaHash &&
      fullPoint.schemaHash === schemaHash && fullPoint.contentFingerprint === lastFull.contentFingerprint;
    const reserve = expectedAdditionalBytes =>
      runLifecycle('backup', { ...options, phase: 'resize', reservation, expectedAdditionalBytes });
    let previousCheck, previousObjects = new Map(), stagedBudget = 0;
    if (!candidate && scratchAvailable && previous?.complete && previous.storageProject === project &&
        !previous.archiveUnavailable && !previous.archiveRemoved) {
      try {
        previousCheck = await verifyPoint(home, previous);
        if (previous.archive && previousCheck.metadataSha256 !== previous.archive.metadataSha256) previousCheck = null;
      }
      catch { /* An invalid previous point cannot supply local bytes. */ }
    }
    if (!candidate && scratchAvailable && previousCheck?.manifest.storageVersions?.project === project &&
        !fullStorageVerificationDue({ now, reason, lastFull: confirmedFull ? lastFull : null })) {
      if (previous.archive) {
        const extractedBytes = previousCheck.entries.reduce((sum, row) => sum + row.size, 0);
        const scratchRoot = storageScratchRoot(home), scratchName = 'restore-' + randomUUID();
        const extraction = path.join(scratchRoot, scratchName);
        try {
          await reserve(extractedBytes);
          await freshBudget(home, extractedBytes, getFreeBytes);
          await updateScratch({ extractionPending: extraction });
          previousInput = await resolveBackupInput(previous.archive.path, { scratchRoot, scratchName });
          const actual = previousInput.archiveReceipt;
          if (!actual || actual.sha256 !== previousCheck.sha256 || actual.metadataSha256 !== previousCheck.metadataSha256 ||
              actual.contentFingerprint !== previousCheck.contentFingerprint ||
              pathKey(previousInput.directory) !== pathKey(path.join(extraction, 'input', 'artifact'))) {
            throw refusal('Storage source archive changed during extraction');
          }
        } catch {
          await closePreviousInput();
          if (index.storageStage?.extractionPending) {
            scratchAvailable = await recoverStorageScratch(home, index, updateScratch);
            if (!scratchAvailable) receipt.protected.push('storage-scratch-unresolved-full-read');
          }
          previousCheck = null;
        }
      } else previousInput = await resolveBackupInput(previous.directory);
      if (previousInput) {
        const versions = storageObjectVersions(previousCheck.manifest);
        previousObjects = new Map(previousCheck.manifest.objects.map(row =>
          [objectKey(row), { ...row, id: row.metadata.id, ...versions.get(objectKey(row)) }]));
      }
    }
    // A new point can use the original format while unknown scratch stays protected.
    // An admitted point must still match the exact fingerprint it started with.
    if (!scratchAvailable && !candidate) project = undefined;
    binding.sourceProject = project;
    const readPrevious = request => previousInput ? localObject(previousInput.directory, previousObjects.get(objectKey(request)), request) : null;
    const stageVerifiedObject = scratchAvailable ? async request => {
      stage ??= await openStorageStage(home, updateScratch, async added => {
        if (added <= stagedBudget) return;
        stagedBudget = Math.max(16 * 1024 ** 2, added, stagedBudget * 2);
        await reserve(stagedBudget);
      }, getFreeBytes);
      return stage.write(request);
    } : undefined;
    const closeStorageInputs = async () => {
      if (stage) { await stage.dispose(); stage = null; }
      await closePreviousInput();
    };
    receipt.storage = initialStorageTraffic();
    const fullReadKeys = new Set();
    progress({ phase: 'source-read' });
    const first = await captureBackupSnapshot({ ...binding, pageSize, now: candidate?.at ?? now, progress,
      readVerifiedObject: readPrevious, stageVerifiedObject, fullReadKeys, storage: receipt.storage });
    const firstWasFull = receipt.storage.localPointReads === 0;
    const recordFullStorage = confirmed => {
      if (project && firstWasFull) index.lastFullStorage = {
        id: confirmed.id, at: now, project, schemaHash, contentFingerprint: confirmed.contentFingerprint,
      };
    };
    let continuation;
    if (candidate) {
      progress({ phase: 'existing-files-verify' });
      if (pendingDirectory(point)) {
        if (point.schemaHash !== first.manifest.schemaSha256 || point.contentFingerprint !== first.contentFingerprint) {
          point.recovery.status = 'needs-preserving-close'; throw incompleteFailure();
        }
        await initializePoint(home, lease, index, point, { resume: true, progress });
      }
      try { continuation = await resumeFiles(home, point, first); }
      catch (error) { point.recovery.status = 'needs-preserving-close'; throw incompleteFailure(); }
      point.directoryIdentity = continuation.identity;
      await saveIndex(home, lease, index);
    }
    const matchingPrevious = !candidate && previous?.complete && !previous.archiveUnavailable &&
      previous.contentFingerprint === first.contentFingerprint;
    if (matchingPrevious && !project) previousCheck = await verifyPoint(home, previous);
    if (matchingPrevious && previousCheck) {
      await closeStorageInputs();
      if (!previous.archive) {
        const forecast = Math.ceil(first.bytes * 1.1) + 16 * 1024 ** 2;
        await runLifecycle('backup', { ...options, phase: 'resize', reservation, expectedAdditionalBytes: forecast });
        await freshBudget(home, forecast, getFreeBytes);
        await compressPoint(home, lease, index, previous, previousCheck, receipt, progress);
      }
      if (project) {
        await first.verifyTablesSource();
        const aliasSource = await verifyPoint(home, previous);
        if (previous.archive && aliasSource.metadataSha256 !== previous.archive.metadataSha256) {
          throw refusal('Backup archive sidecar changed before reuse');
        }
        await first.verifyStorageSource();
      }
      const old = { lastAttempt: index.lastAttempt, lastComplete: index.lastComplete, lastFullStorage: index.lastFullStorage,
        verifiedAt: previous.verifiedAt };
      previous.aliases.push({ name: destination ? path.basename(destination) : 'unchanged-' + now, at: now,
        reason, provenance: binding.provenance, contentFingerprint: first.contentFingerprint,
        schemaHash: first.manifest.schemaSha256, format, verifiedReference: previous.id });
      index.lastAttempt = { at: now, reason, passed: true, reused: previous.id };
      index.lastComplete = { id: previous.id, at: now, schemaHash: first.manifest.schemaSha256 };
      recordFullStorage(previous);
      previous.verifiedAt = now;
      try { await saveIndex(home, lease, index); }
      catch (error) {
        previous.aliases.pop();
        previous.verifiedAt = old.verifiedAt;
        index.lastAttempt = old.lastAttempt; index.lastComplete = old.lastComplete;
        if (old.lastFullStorage) index.lastFullStorage = old.lastFullStorage;
        else delete index.lastFullStorage;
        throw error;
      }
      receipt.reused.push(previous.id);
    } else {
      const id = candidate?.id ?? 'point-' + randomUUID();
      const directory = candidate?.directory ?? (destination ? pathInMaintenanceHome(home, path.resolve(destination)) : path.join(home, 'backups', id));
      if (!candidate && (pathKey(path.dirname(directory)) !== pathKey(path.join(home, 'backups')) ||
          (await probePaths([directory]))[0] !== 'missing')) throw refusal('A new backup destination directly inside HOME/backups is required');
      const forecast = Math.ceil(first.bytes * 2.2) + 16 * 1024 ** 2 + Buffer.byteLength(canonical(first.manifest)) * 4;
      await reserve(forecast);
      progress({ completedFiles: 0, completedBytes: 0 });
      point ??= { id, originalName: path.basename(directory), legacy: false, complete: false, at: now, reason, format,
        ...(project ? { storageProject: project } : {}),
        schemaHash: first.manifest.schemaSha256, contentFingerprint: first.contentFingerprint, directory,
        provenance: binding.provenance, aliases: [{ name: path.basename(directory), at: now }], counts: {
          tables: first.manifest.tables.length, objects: first.manifest.objects.length }, pinned: false,
        materialization: { version: 1, state: 'directory-pending', nonce: randomUUID(), at: now,
          schemaHash: first.manifest.schemaSha256, contentFingerprint: first.contentFingerprint } };
      if (!candidate) index.points.push(point);
      progress({ phase: 'index-publication' });
      await saveIndex(home, lease, index);
      if (!candidate) await initializePoint(home, lease, index, point, { progress });
      progress({ completedFiles: 0, completedBytes: 0 });
      let firstObjectProofs;
      if (candidate && project && !scratchAvailable) {
        const versions = storageObjectVersions(first.manifest);
        firstObjectProofs = new Map(first.manifest.objects.map(row =>
          [objectKey(row), { id: row.metadata.id, size: row.size, sha256: row.sha256, ...versions.get(objectKey(row)) }]));
      }
      const materialized = await captureBackupSnapshot({ ...binding, pageSize, now: point.at, progress,
        readVerifiedObject: project ? async request => await stage?.read(request) ?? await readPrevious(request) : undefined,
        firstObjectProofs, fullReadKeys, storage: receipt.storage,
        sink: await materializationSink(directory, first, getFreeBytes, { ...continuation, identity: point.directoryIdentity, progress }) });
      if (materialized.contentFingerprint !== first.contentFingerprint) throw refusal('Backup snapshot changed before materialization completed');
      await closeStorageInputs();
      if (!continuation?.existing.has('manifest.json')) {
        const bytes = Buffer.from(JSON.stringify(materialized.manifest, null, 2) + '\n');
        progress({ phase: 'manifest-create' });
        const output = await openBackupFile({ directory, file: 'manifest.json', maximumBytes: bytes.length, directoryIdentity: point.directoryIdentity });
        try { progress({ phase: 'manifest-write' }); await output.write(bytes);
          progress({ phase: 'manifest-flush' }); await output.close(); }
        catch (error) { await output.abort().catch(() => {}); throw error; }
      }
      progress({ phase: 'result-verify' });
      if ((await measuredIncomplete(home, point)).identity !== point.directoryIdentity) throw incompleteFailure();
      const checked = await verifyBackupBytes(directory);
      if (checked.contentFingerprint !== first.contentFingerprint || checked.tree.identity !== point.directoryIdentity) throw refusal('Materialized backup bytes differ');
      await freshBudget(home, Math.ceil(first.bytes * 1.1) + 16 * 1024 ** 2, getFreeBytes);
      await preparePointArchive(home, lease, point, checked, progress);
      await holdPointPublication(home, lease, point, checked, async () => {
        if (project) {
          await materialized.verifyTablesSource();
          await materialized.verifyStorageSource();
        }
        const previous = { complete: point.complete, verifiedAt: point.verifiedAt, recovery: point.recovery,
          lastComplete: index.lastComplete, lastAttempt: index.lastAttempt, lastFullStorage: index.lastFullStorage };
        point.complete = true; point.verifiedAt = now;
        if (candidate) point.recovery = { ...point.recovery, status: 'completed' };
        index.lastComplete = { id, at: now, schemaHash: point.schemaHash };
        recordFullStorage(point);
        index.lastAttempt = { at: now, reason, passed: true, ...(candidate ? { resumed: id } : { created: id }) };
        try { await saveIndexHeld(home, index); }
        catch (error) {
          Object.assign(point, { complete: previous.complete, verifiedAt: previous.verifiedAt, recovery: previous.recovery });
          index.lastComplete = previous.lastComplete; index.lastAttempt = previous.lastAttempt;
          if (previous.lastFullStorage) index.lastFullStorage = previous.lastFullStorage;
          else delete index.lastFullStorage;
          throw error;
        }
      }, { progress });
      if (candidate) receipt.resumed.push(id);
      if (!candidate) receipt.created.push(id);
      progress({ phase: 'archive' });
      await compressPoint(home, lease, index, point, checked, receipt, progress);
    }
    // Existing --reuse remains accepted but cannot replace fresh Storage reads.
    if (reuse) receipt.cacheIgnored = true;
    const complete = index.points.find(p => p.id === index.lastComplete.id);
    receipt.verification = { id: complete.id, at: now, contentFingerprint: complete.contentFingerprint,
      schemaHash: complete.schemaHash, format: complete.format, archive: complete.archive?.path, directory: complete.directory };
    await rotatePoints(home, lease, index, now, receipt);
    progress({ phase: 'index-publication' });
    index.lastReceipt = receipt; await saveIndex(home, lease, index); passed = true;
    return receipt;
  } catch (error) {
    receipt ??= { version: 1, at: now, reason, created: [], reused: [], archived: [], protected: [], failed: [] };
    const failureReason = error.code === 'LOW_DISK' ? 'insufficient-space' : error.code === 'INCOMPLETE_BACKUP' ? 'incomplete-managed-slot' : 'backup-not-verified';
    const failure = safeFailure(error, progressState);
    receipt.failed.push({ ...failure, reason: failureReason });
    for (const cleanup of error.cleanupFailures ?? []) (receipt.cleanupFailures ??= []).push({
      operation: cleanup.operation === 'stream-close' ? 'stream-close' : 'cleanup', code: safeFailure(cleanup, {}).code });
    if (index) { index.lastReceipt = receipt; await saveIndex(home, lease, index).catch(() => {}); }
    if (point && !point.complete) {
      const diagnostic = path.join(home, 'maintenance-state', 'backup-failures', point.id + '-' + randomUUID() + '.json');
      try {
        await nativeArchiveOperation('ensure-directories', { records: [path.dirname(diagnostic)] });
        await writeRecords([{ path: diagnostic, value: { version: 1, id: point.id, at: now, initialReason: point.reason, failure } }]);
      } catch { (receipt.cleanupFailures ??= []).push({ operation: 'diagnostic-write', code: 'FAILED' }); }
    }
    primaryFailure = Object.assign(Error(failure.code === 'INCOMPLETE_BACKUP' ? incompleteFailure().message :
      'Backup could not be verified; the dependent maintenance operation must not continue'), { code: failure.code, receipt, cause: error });
    throw primaryFailure;
  } finally {
    for (const dispose of [stage?.dispose, closePreviousInput]) {
      if (!dispose) continue;
      try { await dispose(); }
      catch (cleanup) {
        (receipt.cleanupFailures ??= []).push({ operation: 'storage-scratch-cleanup', code: safeFailure(cleanup, {}).code });
        if (index) { index.lastReceipt = receipt; await saveIndex(home, lease, index).catch(() => {}); }
      }
    }
    try { await runLifecycle('backup', { ...options, phase: 'finish', reservation, passed }); }
    catch (cleanup) {
      (receipt.cleanupFailures ??= []).push({ operation: 'reservation-finish', code: safeFailure(cleanup, {}).code });
      if (index) { index.lastReceipt = receipt; await saveIndex(home, lease, index).catch(() => {}); }
      if (!primaryFailure) throw Object.assign(Error('The backup receipt could not finish its reservation'), {
        code: safeFailure(cleanup, {}).code, receipt, cause: cleanup });
    }
  }
}

async function verifyPoint(home, point) {
  if (point.archive) {
    const expected = path.join(home, 'backups', 'archives', point.id + '.zip');
    if (pathKey(point.archive.path) !== pathKey(expected)) throw refusal('Backup archive is outside its managed slot');
    const metadata = await nativeArchiveOperation('backup-metadata', { file: expected, archiveSha256: point.archive.sha256 });
    const verified = metadata.archive;
    if (verified.sha256 !== point.archive.sha256 || verified.contentFingerprint !== point.archive.contentFingerprint) throw refusal('Backup archive bytes changed');
    const manifest = JSON.parse(Buffer.from(metadata.manifest, 'base64').toString('utf8'));
    const schemaBytes = Buffer.from(metadata.schema, 'base64');
    const files = verified.entries.filter(entry => entry.path !== 'artifact/manifest.json').map(entry => ({
      file: entry.path.replace(/^artifact\//, ''), size: entry.size, sha256: entry.sha256,
    }));
    if (manifest.version !== 2 || manifest.errors?.length !== 0 || backupHash(schemaBytes) !== point.schemaHash ||
        manifest.schemaSha256 !== point.schemaHash || manifest.tables?.length !== point.counts?.tables ||
        manifest.objects?.length !== point.counts?.objects || snapshotFingerprint(manifest, files) !== point.contentFingerprint) throw refusal('Archived backup fingerprint or schema differs');
    if (!validHash(metadata.metadataSha256)) throw refusal('The verified archive sidecar hash is missing');
    storageObjectVersions(manifest);
    if (point.storageProject !== undefined && point.storageProject !== manifest.storageVersions?.project) {
      throw refusal('Archived backup Storage project differs');
    }
    return { ...verified, manifest, metadataSha256: metadata.metadataSha256 };
  }
  if (!point.directory || pathKey(path.dirname(point.directory)) !== pathKey(path.join(home, 'backups'))) throw refusal('The raw backup is outside its managed slot');
  const checked = await verifyBackupBytes(point.directory);
  if (checked.contentFingerprint !== point.contentFingerprint) throw refusal('Previous backup bytes differ');
  if (point.storageProject !== undefined && point.storageProject !== checked.manifest.storageVersions?.project) {
    throw refusal('Backup Storage project differs');
  }
  return checked;
}

async function preparePointArchive(home, lease, point, checked, progress = () => {}) {
  await requireHeldLease(home, lease);
  const destination = path.join(home, 'backups', 'archives', point.id + '.zip');
  const states = await probePaths([destination, destination + '.manifest.json']);
  let published;
  progress({ phase: 'archive-create' });
  // Only native ResumePublication can prove ownership of a published ZIP and
  // its still-staged sidecar after interruption between the two MoveNew calls.
  if ((states.every(state => state === 'missing') && !point.archive) || (states[0] === 'plain' && states[1] === 'missing')) {
    const { groups } = await catalogArchiveGroups([{ source: point.directory, prefix: 'artifact' }]);
    published = await publishEvidenceArchive({ groups, destination,
      targetFingerprint: checked.tree.fingerprint, targetIdentity: checked.tree.identity });
  } else if (!states.every(state => state === 'plain')) throw refusal('The incomplete archive pair remains protected');
  progress({ phase: 'archive-verify' });
  const verified = await verifyArchive(destination);
  for (const prior of [published, point.archive].filter(Boolean)) if (verified.sha256 !== prior.sha256 ||
      verified.contentFingerprint !== prior.contentFingerprint || verified.metadataSha256 !== prior.metadataSha256) throw refusal('Archive reread differs');
  const archive = { format: verified.format, path: verified.path, sha256: verified.sha256,
    contentFingerprint: verified.contentFingerprint, metadataSha256: verified.metadataSha256, verifiedAt: verified.verifiedAt };
  await verifyPoint(home, { ...point, archive });
  point.archive = archive;
}

async function compressPoint(home, lease, index, point, checked, receipt, progress = () => {}) {
  if (!point.archive) await preparePointArchive(home, lease, point, checked, progress);
  const verified = await verifyPoint(home, point);
  point.rawRemovalIntent = { at: receipt.at, directory: point.directory, archivePath: verified.path,
    archiveSha256: verified.sha256, targetFingerprint: checked.tree.fingerprint, targetIdentity: checked.tree.identity };
  progress({ phase: 'index-publication' });
  await saveIndex(home, lease, index);
  // Preserve the archived point before any source removal, including interruption.
  progress({ phase: 'source-removal' });
  let removed;
  try { removed = await deleteArchivedTarget({ archive: verified, target: point.directory,
    targetFingerprint: checked.tree.fingerprint, targetIdentity: checked.tree.identity, resume: false }, async phase => {
    if (!await terminalProtection(home, index, point, receipt.at, false)) return false;
    if (phase === 'commit') {
      point.rawRemovalIntent.authorizedAt = new Date().toISOString();
      await saveIndexHeld(home, index);
    }
    return true;
  }, run => withReservationGate(home, lease, run)); }
  catch {
    // Complete refers to the held verified ZIP pair. A later raw addition must
    // survive intact and cannot authorize source removal or alter that archive.
    removed = { status: 'protected' };
    receipt.protected.push({ id: point.id, reason: 'raw-or-archive-not-reverified' });
  }
  point.rawRemoved = removed.status === 'completed';
  point.rawRemovalOutcome = { at: new Date().toISOString(), status: removed.status, confirmedDeletion: point.rawRemoved };
  receipt.archived.push({ id: point.id, archive: point.archive.path, sourceRemoved: point.rawRemoved });
}

async function rotationProof(home, index, current, now) {
  const record = index.lastVerified;
  if (!current?.complete || current.archiveRemoved || current.archive?.format !== 'zip-v1' || !record || !validHash(record.evidenceSha256) || typeof record.evidencePath !== 'string' ||
      relativeWithin(path.join(home, 'maintenance-state', 'restore-evidence'), record.evidencePath) === null) return null;
  const { bytes, value } = await smallJson(record.evidencePath);
  const restored = index.points.find(point => point.id === value.backupId);
  if (!restored?.complete || restored.archiveRemoved || restored.archive?.format !== 'zip-v1' || restored.schemaHash !== current.schemaHash || restored.format !== current.format ||
      backupHash(bytes) !== record.evidenceSha256 || canonical(value) !== canonical(record.proof) || !rotationEvidenceMatches(value, restored, now, home)) return null;
  const protectedBackups = [];
  for (const point of [restored, ...(current.id === restored.id ? [] : [current])]) {
    const verified = await verifyPoint(home, point);
    if (verified.format !== 'zip-v1' || !validHash(verified.metadataSha256) || point.id===value.backupId && verified.metadataSha256!==value.sourceSidecarSha256) return null;
    protectedBackups.push({ id: point.id, file: verified.path, sha256: verified.sha256, metadataSha256: verified.metadataSha256 });
  }
  return { proof: value, protectedBackups };
}

export function backupPinsPoint(home, point, pins) {
  const references = [point.directory, point.archive?.path, point.archive && point.archive.path + '.manifest.json'].filter(Boolean)
    .map(file => pathInMaintenanceHome(home, file));
  return pins.some(pin => {
    if (pin === point.id) return true;
    if (typeof pin !== 'string' || !path.isAbsolute(pin)) return false;
    let actual = absolutePath(pin);
    try { actual = pathInMaintenanceHome(home, actual); } catch { /* External ancestor/worktree pins keep their original path, as inventory. */ }
    return references.some(ref => relativeWithin(actual, ref) !== null || relativeWithin(ref, actual) !== null);
  });
}

async function taskPins(home, point) {
  const root = path.join(home, 'maintenance-state', 'tasks');
  const names = await nativeArchiveOperation('list', { target: root });
  for (const name of names) {
    if (!/^[a-z0-9][a-z0-9_-]{0,89}\.json$/i.test(name)) throw refusal('Unknown task protection record');
    const task = await guardedJson(path.join(root, name));
    if (!Array.isArray(task.pins)) throw refusal('Task pins cannot be verified');
    if (backupPinsPoint(home, point, task.pins)) return true;
  }
  return false;
}

// Large ZIP verification is finished before this metadata-only terminal check.
// The native confirm+commit stays within the caller's reservation gate, shared
// with updateTask and updateBackupIndex. No ZIP or source-body reads here.
async function terminalProtection(home, baseline, point, now, needsRestore) {
  const taskRoot = path.join(home, 'maintenance-state', 'tasks');
  const names = await nativeArchiveOperation('list', { target: taskRoot });
  if (names.some(name => !/^[a-z0-9][a-z0-9_-]{0,89}\.json$/i.test(name))) return false;
  const evidencePath = needsRestore ? baseline.lastVerified?.evidencePath : null;
  if (needsRestore && !evidencePath) return false;
  const files = [indexFile(home), ...(evidencePath ? [evidencePath] : []), ...names.map(name => path.join(taskRoot, name))];
  const records = await readGuardedRecords(files);
  const fresh = JSON.parse(records.get(indexFile(home)));
  if (fresh.version !== 1 || !Array.isArray(fresh.points) || canonical(fresh.lastComplete) !== canonical(baseline.lastComplete)) return false;
  const candidate = fresh.points.find(p => p.id === point.id);
  if (!candidate?.complete || candidate.legacy !== false || candidate.pinned || candidate.restorePins?.length || candidate.archiveUnavailable ||
      canonical(candidate) !== canonical(point)) return false;
  for (const name of names) {
    const task = JSON.parse(records.get(path.join(taskRoot, name)));
    if (!Array.isArray(task.pins) || backupPinsPoint(home, candidate, task.pins)) return false;
  }
  if (!needsRestore) return true;
  const evidence = records.get(evidencePath);
  if (!evidence || backupHash(evidence) !== baseline.lastVerified.evidenceSha256 ||
      canonical(fresh.lastVerified) !== canonical(baseline.lastVerified)) return false;
  const proof = JSON.parse(evidence), restored = fresh.points.find(p => p.id === proof.backupId);
  const current = fresh.points.find(p => p.id === fresh.lastComplete?.id);
  const originalCurrent = baseline.points.find(p => p.id === baseline.lastComplete?.id);
  const originalRestored = baseline.points.find(p => p.id === proof.backupId);
  return Boolean(restored?.complete && current?.complete && !restored.archiveUnavailable && !current.archiveUnavailable &&
    canonical(proof) === canonical(fresh.lastVerified.proof) && rotationEvidenceMatches(proof, restored, now, home) &&
    restored.schemaHash === current.schemaHash && restored.format === current.format &&
    canonical(current) === canonical(originalCurrent) && canonical(restored) === canonical(originalRestored) &&
    selectBackupRetention(fresh.points.filter(p => !p.archiveRemoved && !p.archiveUnavailable)
      .map(p => ({ ...p, restored: p.id === proof.backupId })), now).eligible.includes(point.id));
}

async function reconcileRemovalIntents(home, index, now) {
  let changed = false;
  for (const point of index.points) {
    if (point.legacy !== false || !validId(point.id) || !point.complete || !point.archive) continue;
    const expected = path.join(home, 'backups', 'archives', point.id + '.zip');
    if (pathKey(point.archive.path) !== pathKey(expected)) continue;
    if (point.pruneIntent && !point.pruneOutcome && point.pruneIntent.archiveSha256 === point.archive.sha256) {
      const intent = point.pruneIntent;
      const exactAuthorization = intent.archivePath === expected && validHash(intent.metadataSha256) &&
        validHash(intent.evidenceSha256) && Number.isFinite(Date.parse(intent.authorizedAt));
      const states = await probePaths([expected, expected + '.manifest.json']);
      const absent = states.every(state => state === 'missing');
      point.pruneOutcome = { at: now, status: absent ? (exactAuthorization ? 'missing-after-authorized-intent' :
        'missing-after-unconfirmed-intent') : states.every(state => state === 'plain') ? 'pair-present-after-interruption' : 'partial-pair-protected',
      confirmedDeletion: false };
      if (!states.every(state => state === 'plain')) point.archiveUnavailable = true;
      changed = true;
    }
    if (!point.rawRemoved && !point.rawRemovalOutcome && point.directory &&
        pathKey(path.dirname(point.directory)) === pathKey(path.join(home, 'backups'))) {
      const [state] = await probePaths([point.directory]);
      const intent = point.rawRemovalIntent;
      const exactIntent = intent?.archivePath === expected && intent.directory === point.directory &&
        intent.archiveSha256 === point.archive.sha256 && validHash(intent.targetFingerprint) && typeof intent.targetIdentity === 'string';
      if (!exactIntent && state === 'plain') continue;
      point.rawMissing = state === 'missing';
      point.rawRemovalOutcome = { at: now, status: point.rawMissing ? (exactIntent ? 'missing-after-intent' : 'missing-without-authorized-intent') :
        state === 'plain' ? 'source-present-after-interruption' : 'unverified-source-protected', confirmedDeletion: false };
      changed = true;
    }
  }
  return changed;
}

async function rotatePoints(home, lease, index, now, receipt) {
  const current = index.points.find(p => p.id === index.lastComplete?.id);
  if (!current?.complete || localDay(index.lastComplete.at) !== localDay(now)) { receipt.protected.push('no-fresh-complete-backup'); return; }
  let verifiedSources;
  try { verifiedSources = await rotationProof(home, index, current, now); }
  catch { receipt.protected.push('restore-evidence-or-source-unavailable'); return; }
  if (!verifiedSources) { receipt.protected.push('matching-verified-restore-required'); return; }
  const { proof, protectedBackups } = verifiedSources;
  const selected = selectBackupRetention(index.points.filter(p => !p.archiveRemoved && !p.archiveUnavailable).map(p => ({ ...p, restored: p.id === proof.backupId })), now);
  for (const id of selected.eligible) {
    const point = index.points.find(p => p.id === id);
    try {
      if (point.schemaHash !== proof.schemaHash || point.format !== proof.format) {
        receipt.protected.push({ id, reason: 'different-schema-or-format-requires-own-restore' });
        continue;
      }
      if (point.legacy !== false || !point.complete || !point.archive || !(point.rawRemoved || point.rawMissing) || point.archiveRemoved || point.archiveUnavailable || point.pinned ||
          point.id === proof.backupId || await taskPins(home, point)) continue;
      const verified = await verifyPoint(home, point);
      const sidecar = await nativeArchiveOperation('hash-file', { target: verified.path + '.manifest.json' });
      point.pruneIntent = { at: now, archivePath: verified.path, archiveSha256: verified.sha256,
        metadataSha256: sidecar.sha256, evidenceSha256: index.lastVerified.evidenceSha256 };
      delete point.pruneOutcome;
      await saveIndex(home, lease, index);
      const outcome = await nativeArchiveOperation('backup-prune', { file: verified.path, archiveSha256: verified.sha256,
        archiveMetadataSha256: sidecar.sha256,
        protectedBackups,
        target: home, destination: id }, async phase => {
        if (!await terminalProtection(home, index, point, now, true)) return false;
        if (phase === 'commit') {
          point.pruneIntent.authorizedAt = new Date().toISOString();
          await saveIndexHeld(home, index);
        }
        return true;
      }, run => withReservationGate(home, lease, run));
      if (outcome.status === 'completed') {
        point.prunedAt = now; point.archiveRemoved = true; receipt.archived.push({ id, pruned: true });
      } else receipt.protected.push({ id, reason: 'retention-protection-changed' });
      point.pruneOutcome = { at: now, status: outcome.status };
      await saveIndex(home, lease, index);
    } catch {
      receipt.protected.push({ id, reason: 'retention-not-authorized' });
      return;
    }
  }
}

export async function backupCli(args = []) {
  const flags = new Map();
  while (args.length) {
    const name = args.shift(), value = args.shift();
    if (!['--destination', '--schema', '--env', '--reuse', '--page-size', '--reason', '--home', '--resume', '--preserve-incomplete'].includes(name) || !value || value.startsWith('--') || flags.has(name)) throw refusal('Invalid backup options');
    flags.set(name, value);
  }
  const home = await resolveMaintenanceHome({ explicitHome: flags.has('--home') ? path.resolve(flags.get('--home')) : undefined });
  return withLifecycleLock(home, 'backup', lease => maintainBackups({ home, lease, reason: flags.get('--reason') ?? 'routine',
    pageSize: flags.get('--page-size'), schemaPath: flags.get('--schema'), envPath: flags.get('--env'),
    destination: flags.get('--destination'), reuse: flags.get('--reuse'), resume: flags.get('--resume'),
    preserveIncomplete: flags.get('--preserve-incomplete') }), inheritedMaintenanceLease());
}

export async function maintainAvailableBackups(event, context) {
  if (!['start', 'install', 'rollback'].includes(event)) return;
  const backup=await maintainBackups({ ...context, reason: 'routine' });
  // Even an unchanged-day backup receipt must not bypass a due restore.
  const restore=await maintainAvailableRestore(context);
  return {...backup,restore};
}
