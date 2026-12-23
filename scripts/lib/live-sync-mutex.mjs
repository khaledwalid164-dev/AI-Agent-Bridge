import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const RETRY_MS = 30;
const EMPTY_LOCK_STALE_MS = 5_000;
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
async function isStaleEmptyFile(file, emptyStaleMs = EMPTY_LOCK_STALE_MS) {
  try {
    const info = await stat(file);
    if (info.size !== 0) return null;
    if (Date.now() - info.mtimeMs < emptyStaleMs) return null;
    return info;
  } catch {
    return null;
  }
}
function transient(error) {
  return process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
}

/** Serialize reclamation; a live or freshly unreadable owner is never reclaimed. */
async function reapDeadOwner(file, emptyStaleMs = EMPTY_LOCK_STALE_MS) {
  const owner = await readOwner(file);
  const deadOwner = ownerIsDead(owner?.pid);
  const staleEmptyInfo = !deadOwner && owner === null ? await isStaleEmptyFile(file, emptyStaleMs) : null;
  if (!deadOwner && !staleEmptyInfo) return;
  const guard = file + '.reap';
  const guardToken = randomUUID();
  let handle;
  try {
    handle = await open(guard, 'wx');
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: guardToken }), 'utf8');
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(guard).catch(() => {});
    }
    if (error?.code === 'EEXIST') {
      const guardOwner = await readOwner(guard);
      const guardDead = ownerIsDead(guardOwner?.pid);
      const guardStaleEmpty = !guardDead && guardOwner === null ? await isStaleEmptyFile(guard, emptyStaleMs) : null;
      if (guardDead) {
        const recheckGuard = await readOwner(guard);
        if (ownerIsDead(recheckGuard?.pid) && (!guardOwner?.token || recheckGuard?.token === guardOwner.token)) {
          await unlink(guard).catch(() => {});
        }
      } else if (guardStaleEmpty) {
        const recheckInfo = await isStaleEmptyFile(guard, emptyStaleMs);
        if (recheckInfo && recheckInfo.mtimeMs === guardStaleEmpty.mtimeMs && (!guardStaleEmpty.ino || recheckInfo.ino === guardStaleEmpty.ino)) {
          await unlink(guard).catch(() => {});
        }
      }
      return;
    }
    if (transient(error)) return;
    throw error;
  }
  try {
    // Another reaper might have completed before we acquired its guard.
    // Only a positively dead owner or a verified stale 0-byte SIGKILL remnant may be removed.
    if (deadOwner) {
      const recheck = await readOwner(file);
      if (ownerIsDead(recheck?.pid) && (!owner?.token || recheck?.token === owner.token)) {
        try { await unlink(file); }
        catch (error) { if (error?.code !== 'ENOENT' && !transient(error)) throw error; }
      }
    } else if (staleEmptyInfo) {
      const recheckInfo = await isStaleEmptyFile(file, emptyStaleMs);
      if (recheckInfo && recheckInfo.mtimeMs === staleEmptyInfo.mtimeMs && (!staleEmptyInfo.ino || recheckInfo.ino === staleEmptyInfo.ino)) {
        try { await unlink(file); }
        catch (error) { if (error?.code !== 'ENOENT' && !transient(error)) throw error; }
      }
    }
  } finally {
    await handle.close().catch(() => {});
    const currentGuard = await readOwner(guard);
    if (currentGuard?.token === guardToken) {
      await unlink(guard).catch(() => {});
    }
  }
}

export async function withFileMutex(file, fn, { harness = 'cli', deadlineMs = 20_000, emptyStaleMs = EMPTY_LOCK_STALE_MS } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const deadline = Date.now() + deadlineMs;
  const token = randomUUID();
  let handle;
  while (!handle) {
    try { handle = await open(file, 'wx'); }
    catch (error) {
      if (error?.code === 'EEXIST') await reapDeadOwner(file, emptyStaleMs);
      else if (!transient(error)) throw error;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`Timed out acquiring mutex: ${path.basename(file)}`), { code: 'LIVE_SYNC_MUTEX_BUSY' });
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_MS + Math.floor(Math.random() * 61)));
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now(), harness, token }), 'utf8');
    await handle.close();
    handle = null;
  } catch (error) {
    // Exclusive acquisition succeeded, but writing ownership failed. Do not
    // enter the protected callback with an unpublished owner.
    await handle?.close().catch(() => {});
    await unlink(file).catch(() => {});
    throw error;
  }
  try {
    return await fn();
  } finally {
    await handle?.close().catch(() => {});
    // Do not delete a replacement created by a different owner.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await readOwner(file);
      if (current?.token === token) {
        try { await unlink(file); break; }
        catch (err) { if (err?.code === 'ENOENT' || !transient(err)) break; }
      } else if (current !== null) {
        break;
      }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
}
