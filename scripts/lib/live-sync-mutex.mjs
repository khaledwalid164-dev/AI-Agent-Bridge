import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const RETRY_MS = 30;
function ownerIsDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}
async function readOwner(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}
function transient(error) {
  return process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
}

/** Serialize reclamation; a live or unreadable owner is never reclaimed by age. */
async function reapDeadOwner(file) {
  if (!ownerIsDead((await readOwner(file))?.pid)) return;
  const guard = file + '.reap';
  let handle;
  try { handle = await open(guard, 'wx'); }
  catch (error) {
    if (error?.code === 'EEXIST' || transient(error)) return;
    throw error;
  }
  try {
    // Another reaper might have completed before we acquired its guard.
    // Only a positively dead owner may be removed. New acquisitions cannot
    // succeed while that owner's lock exists. Never remove an unknown owner.
    if (ownerIsDead((await readOwner(file))?.pid)) {
      try { await unlink(file); }
      catch (error) { if (error?.code !== 'ENOENT' && !transient(error)) throw error; }
    }
  } finally {
    await handle.close();
    await unlink(guard).catch(() => {});
  }
}

export async function withFileMutex(file, fn, { harness = 'cli', deadlineMs = 20_000 } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const deadline = Date.now() + deadlineMs;
  const token = randomUUID();
  let handle;
  while (!handle) {
    try { handle = await open(file, 'wx'); }
    catch (error) {
      if (error?.code === 'EEXIST') await reapDeadOwner(file);
      else if (!transient(error)) throw error;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`Timed out acquiring mutex: ${path.basename(file)}`), { code: 'LIVE_SYNC_MUTEX_BUSY' });
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_MS + Math.floor(Math.random() * 61)));
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now(), harness, token }), 'utf8');
  } catch (error) {
    // Exclusive acquisition succeeded, but writing ownership failed. Do not
    // enter the protected callback with an unpublished owner.
    await handle.close().catch(() => {});
    await unlink(file).catch(() => {});
    throw error;
  }
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    // Do not delete a replacement created by a different owner.
    if ((await readOwner(file))?.token === token) await unlink(file).catch(() => {});
  }
}
