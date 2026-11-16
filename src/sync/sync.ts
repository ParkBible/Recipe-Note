import type { Recipe } from '@/types';
import {
  ORPHAN_IMAGE_GRACE_MS,
  db,
  emitRecipesChanged,
  imageIdsOf,
  onRecipesChanged,
  pruneOrphanImages,
  versionOf,
  type ChangeSource,
  type Tombstone,
} from '@/data/db';
import { clearFridge, onFridgeChanged, syncFridge } from '@/data/fridge';
import {
  AuthRequiredError,
  deleteDriveFile,
  downloadSyncFile,
  listImageFiles,
  uploadImageFile,
  uploadSyncFile,
  type SyncFile,
} from './drive';

/**
 * 이 기기 IndexedDB ↔ 드라이브 파일 동기화. 매번 양쪽을 레시피 단위로 합친다.
 * - 같은 레시피는 updatedAt(없으면 createdAt)이 늦은 쪽이 이긴다.
 * - 삭제 기록(tombstone)이 그 레시피의 마지막 수정보다 늦으면 삭제가 이긴다.
 * 파일 전체를 덮어쓰는 방식보다 두 기기에서 서로 다른 레시피를 고쳐도 둘 다 남는다.
 * 냉장고 재료 목록(이 기기 localStorage)도 같은 파일에 실어 합친다. 규칙은 data/fridge.ts.
 */

export type SyncStatus = 'off' | 'idle' | 'syncing' | 'error' | 'auth';

const LOCAL_DEBOUNCE_MS = 2_000;
const FOCUS_THROTTLE_MS = 30_000;
/** 삭제 기록은 이 기간이 지나면 정리한다. 그동안 한 번도 동기화 안 한 기기의 레시피는 되살아날 수 있다 */
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function merge(local: SyncFile, remote: SyncFile): SyncFile {
  const tombstones = new Map<string, Tombstone>();
  for (const t of [...local.tombstones, ...remote.tombstones]) {
    const prev = tombstones.get(t.id);
    if (!prev || t.deletedAt > prev.deletedAt) tombstones.set(t.id, t);
  }

  const recipes = new Map<string, Recipe>();
  for (const r of [...local.recipes, ...remote.recipes]) {
    const prev = recipes.get(r.id);
    if (!prev || versionOf(r) > versionOf(prev)) recipes.set(r.id, r);
  }

  for (const [id, recipe] of recipes) {
    const t = tombstones.get(id);
    if (!t) continue;
    if (t.deletedAt >= versionOf(recipe)) recipes.delete(id);
    else tombstones.delete(id); // 삭제 뒤에 다른 기기에서 다시 고친 레시피는 살린다
  }

  const cutoff = new Date(Date.now() - TOMBSTONE_TTL_MS).toISOString();
  return {
    version: 1,
    recipes: [...recipes.values()],
    tombstones: [...tombstones.values()].filter((t) => t.deletedAt >= cutoff),
  };
}

const EMPTY: SyncFile = { version: 1, recipes: [], tombstones: [] };

const readLocal = async (): Promise<SyncFile> => ({
  version: 1,
  recipes: await db.recipes.toArray(),
  tombstones: await db.tombstones.toArray(),
});

const sortById = (f: SyncFile) => ({
  recipes: [...f.recipes].sort((a, b) => a.id.localeCompare(b.id)),
  tombstones: [...f.tombstones].sort((a, b) => a.id.localeCompare(b.id)),
  fridge: f.fridge ?? null,
});

const sameContent = (a: SyncFile, b: SyncFile) => JSON.stringify(sortById(a)) === JSON.stringify(sortById(b));

/** 원격을 이 기기와 합쳐 반영하고, 합친 결과(= 올릴 내용)를 돌려준다. 한 트랜잭션이라 그 사이 저장된 레시피도 잃지 않는다 */
async function mergeIntoLocal(remote: SyncFile): Promise<{ merged: SyncFile; changed: boolean }> {
  return db.transaction('rw', db.recipes, db.tombstones, async () => {
    const current = await readLocal();
    const merged = merge(current, remote);
    const changed = !sameContent(merged, current);
    if (changed) {
      await db.recipes.clear();
      await db.recipes.bulkPut(merged.recipes);
      await db.tombstones.clear();
      await db.tombstones.bulkPut(merged.tombstones);
    }
    return { merged, changed };
  });
}

// 사진 구성이 그대로면 드라이브 사진 목록 조회를 건너뛴다. 하루 지난 고아 사진을 지우기 위해 가끔은 그래도 돈다
const IMAGE_RESYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
let lastImageSync: { key: string; at: number } | undefined;

/** 레시피 JSON 을 올린 뒤에 호출한다. 이 기기에만 있는 사진을 올리고, 레시피에서 빠진 사진은 양쪽에서 정리한다 */
async function syncImages(merged: SyncFile, isCurrent: () => boolean) {
  const referenced = imageIdsOf(merged.recipes);
  const localIds = (await db.images.toCollection().primaryKeys()) as string[];
  const key = `${[...referenced].sort().join(',')}|${[...localIds].sort().join(',')}`;
  if (lastImageSync?.key === key && Date.now() - lastImageSync.at < IMAGE_RESYNC_INTERVAL_MS) return;

  const cutoff = new Date(Date.now() - ORPHAN_IMAGE_GRACE_MS).toISOString();
  const remote = await listImageFiles();
  const remoteIds = new Set(remote.map((f) => f.imageId));

  for (const id of localIds) {
    if (!isCurrent()) return;
    if (!referenced.has(id) || remoteIds.has(id)) continue;
    const image = await db.images.get(id);
    if (image) await uploadImageFile(id, image.blob);
  }
  for (const file of remote) {
    if (!isCurrent()) return;
    if (!referenced.has(file.imageId) && file.modifiedTime < cutoff) await deleteDriveFile(file.fileId);
  }
  await pruneOrphanImages(referenced);
  if (isCurrent()) lastImageSync = { key, at: Date.now() };
}

const OWNER_KEY = 'recipe-note:sync-owner';

/**
 * 로그인한 계정과 이 기기 데이터의 주인이 다르면 로컬을 비운다. 다른 계정의 레시피가 이 계정 드라이브로 섞여 올라가지 않게.
 * 처음 로그인하는 기기(주인 기록 없음)는 로그인 전에 저장한 레시피를 그대로 이 계정으로 올린다.
 */
export async function claimLocalData(email: string) {
  let owner: string | null = null;
  try {
    owner = localStorage.getItem(OWNER_KEY);
  } catch {
    /* 저장소 접근 불가면 주인 확인 없이 진행 */
  }
  if (owner && owner !== email) {
    await db.transaction('rw', db.recipes, db.tombstones, db.images, async () => {
      await db.recipes.clear();
      await db.tombstones.clear();
      await db.images.clear();
    });
    clearFridge();
    emitRecipesChanged('remote');
  }
  try {
    localStorage.setItem(OWNER_KEY, email);
  } catch {
    /* noop */
  }
}

// ── 실행 관리 ────────────────────────────────────────────────

let status: SyncStatus = 'off';
let lastSyncedAt: Date | null = null;
let running: Promise<void> | null = null;
let rerun = false;
let debounce: ReturnType<typeof setTimeout> | undefined;
let lastAttempt = 0;
/** startSync·stopSync 마다 올린다. 로그아웃 전에 시작한 동기화가 끝나며 상태를 덮어쓰지 않게 */
let generation = 0;
const statusListeners = new Set<() => void>();

const setStatus = (next: SyncStatus) => {
  status = next;
  statusListeners.forEach((l) => l());
};

export const getSyncState = () => ({ status, lastSyncedAt });

export function onSyncStateChanged(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

async function runOnce() {
  const gen = generation;
  const settle = (next: SyncStatus) => gen === generation && setStatus(next);
  lastAttempt = Date.now();
  setStatus('syncing');
  try {
    const remote = await downloadSyncFile();
    if (gen !== generation) return;
    const { merged: mergedRecipes, changed } = await mergeIntoLocal(remote?.data ?? EMPTY);
    if (changed) emitRecipesChanged('remote');
    const fridge = syncFridge(remote?.data.fridge);
    const merged: SyncFile = fridge ? { ...mergedRecipes, fridge } : mergedRecipes;
    // 원격과 내용이 같으면 올리지 않는다
    if (!remote || !sameContent(merged, remote.data)) {
      if (gen !== generation) return;
      await uploadSyncFile(merged, remote?.fileId ?? null);
    }
    // 사진은 레시피 내용과 별개라, 실패해도 레시피 동기화는 성공으로 두고 다음 동기화 때 다시 시도한다
    await syncImages(merged, () => gen === generation).catch((e) => console.warn('[sync] images', e));
    if (gen === generation) lastSyncedAt = new Date();
    settle('idle');
  } catch (e) {
    console.error('[sync]', e);
    settle(e instanceof AuthRequiredError ? 'auth' : 'error');
  }
}

/** 지금 동기화. 이미 도는 중이면 끝난 뒤 한 번 더 돌린다 */
export function syncNow(): Promise<void> {
  if (status === 'off') return Promise.resolve();
  clearTimeout(debounce);
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    do {
      rerun = false;
      await runOnce();
    } while (rerun && status === 'idle');
    running = null;
  })();
  return running;
}

let detach: (() => void) | undefined;

/** 로그인 확인 후 호출. 시작 시 한 번, 이 기기에서 바꾼 뒤 2초, 창으로 돌아올 때(30초 간격) 동기화한다 */
export function startSync() {
  if (detach) return;
  generation++;
  setStatus('idle');
  const scheduleLocal = (source: ChangeSource) => {
    if (source !== 'local') return;
    clearTimeout(debounce);
    debounce = setTimeout(syncNow, LOCAL_DEBOUNCE_MS);
  };
  const offRecipes = onRecipesChanged(scheduleLocal);
  const offFridge = onFridgeChanged(scheduleLocal);
  const onVisible = () => {
    if (document.visibilityState === 'visible' && Date.now() - lastAttempt > FOCUS_THROTTLE_MS) void syncNow();
  };
  document.addEventListener('visibilitychange', onVisible);
  detach = () => {
    offRecipes();
    offFridge();
    document.removeEventListener('visibilitychange', onVisible);
    clearTimeout(debounce);
  };
  void syncNow();
}

export function stopSync() {
  detach?.();
  detach = undefined;
  generation++;
  lastImageSync = undefined;
  rerun = false;
  setStatus('off');
}
