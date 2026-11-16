import Dexie, { type EntityTable } from 'dexie';
import type { Recipe } from '@/types';

/**
 * 브라우저 저장소(IndexedDB). 레시피 원본은 이 기기에 있고, 구글 드라이브는 기기 간 동기화·백업용이다.
 * 삭제는 tombstones 에 남겨 두어, 다른 기기와 합칠 때 지운 레시피가 되살아나지 않게 한다.
 */

export interface Tombstone {
  id: string;
  /** ISO 8601 */
  deletedAt: string;
}

export interface StoredImage {
  id: string;
  blob: Blob;
  /** ISO 8601. 아직 어느 레시피에도 안 붙은 사진을 언제 정리할지 정하는 기준 */
  createdAt: string;
}

export const db = new Dexie('recipe-note') as Dexie & {
  recipes: EntityTable<Recipe, 'id'>;
  tombstones: EntityTable<Tombstone, 'id'>;
  images: EntityTable<StoredImage, 'id'>;
};

db.version(1).stores({
  recipes: 'id, createdAt',
  tombstones: 'id',
});

db.version(2).stores({
  images: 'id',
});

/**
 * 어느 레시피에도 안 붙은 사진도 이 시간 동안은 지우지 않는다.
 * 편집 중 고른 사진(아직 저장 전)과, 다른 기기가 JSON 을 올린 직후 아직 이 기기가 못 받은 사진을 지키기 위해서다.
 */
export const ORPHAN_IMAGE_GRACE_MS = 24 * 60 * 60 * 1000;

export const imageIdsOf = (recipes: Recipe[]) =>
  new Set(recipes.map((r) => r.imageId).filter((id): id is string => !!id));

/** 이 기기에서 레시피에 안 붙은 지 오래된 사진을 지운다. 로그인 여부와 상관없이 앱을 켤 때와 동기화 때 돈다 */
export async function pruneOrphanImages(referenced?: Set<string>) {
  const refs = referenced ?? imageIdsOf(await db.recipes.toArray());
  const cutoff = new Date(Date.now() - ORPHAN_IMAGE_GRACE_MS).toISOString();
  const stale = await db.images.filter((image) => !refs.has(image.id) && image.createdAt < cutoff).primaryKeys();
  if (stale.length) await db.images.bulkDelete(stale);
}

/** 동기화 병합에서 어느 쪽이 최신인지 비교하는 시각 */
export const versionOf = (recipe: Recipe) => recipe.updatedAt ?? recipe.createdAt;

export type ChangeSource = 'local' | 'remote';
const listeners = new Set<(source: ChangeSource) => void>();

/** 레시피가 바뀌면 알림. local = 이 기기에서 저장·수정·삭제, remote = 동기화로 다른 기기 변경이 들어옴 */
export function onRecipesChanged(listener: (source: ChangeSource) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitRecipesChanged(source: ChangeSource) {
  listeners.forEach((l) => l(source));
}
