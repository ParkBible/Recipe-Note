import type { ChangeSource } from './db';

/**
 * 냉장고 재료 목록. 이 기기 localStorage 에 두고, 동기화 때는 목록 전체를 한 덩어리로 보고 나중에 고친 쪽이 이긴다.
 * 재료 하나하나를 합치지 않는 건, 보통 한 기기에서 몰아서 고치고 동기화가 2초·창 복귀마다 돌아서다.
 */

const ITEMS_KEY = 'fridge';
const UPDATED_AT_KEY = 'fridge:updatedAt';

export const DEFAULT_FRIDGE = ['계란', '대파', '토마토', '김치', '밥'];

export interface FridgeState {
  items: string[];
  /** ISO 8601 */
  updatedAt: string;
}

/** 이 기기에 저장된 목록. updatedAt 이 null 이면 동기화가 생기기 전에 저장한 목록이다 */
export interface StoredFridge {
  items: string[];
  updatedAt: string | null;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string');

export const isFridgeState = (value: unknown): value is FridgeState => {
  const v = value as Partial<FridgeState> | null;
  return isStringArray(v?.items) && typeof v.updatedAt === 'string';
};

const sameItems = (a: string[], b: string[]) => a.length === b.length && a.every((name, i) => name === b[i]);

/** 저장된 목록이 없으면 null. 예전엔 냉장고 화면을 열기만 해도 기본 재료가 저장돼서, 그대로면 고친 적 없는 것으로 본다 */
export function readStoredFridge(): StoredFridge | null {
  try {
    const items: unknown = JSON.parse(localStorage.getItem(ITEMS_KEY) ?? 'null');
    if (!isStringArray(items)) return null;
    const updatedAt = localStorage.getItem(UPDATED_AT_KEY);
    if (!updatedAt && sameItems(items, DEFAULT_FRIDGE)) return null;
    return { items, updatedAt };
  } catch {
    return null;
  }
}

const listeners = new Set<(source: ChangeSource) => void>();

/** 냉장고 목록이 바뀌면 알림. local = 이 기기에서 고침, remote = 동기화로 다른 기기 목록이 들어옴 */
export function onFridgeChanged(listener: (source: ChangeSource) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function saveFridge(items: string[], source: ChangeSource, updatedAt = new Date().toISOString()) {
  try {
    localStorage.setItem(ITEMS_KEY, JSON.stringify(items));
    localStorage.setItem(UPDATED_AT_KEY, updatedAt);
  } catch {
    /* 저장소 접근 불가면 이번 화면에서만 유지된다 */
  }
  listeners.forEach((l) => l(source));
}

export function clearFridge() {
  try {
    localStorage.removeItem(ITEMS_KEY);
    localStorage.removeItem(UPDATED_AT_KEY);
  } catch {
    /* noop */
  }
  listeners.forEach((l) => l('remote'));
}

export function mergeFridge(local: StoredFridge | null, remote: FridgeState | undefined): FridgeState | undefined {
  if (!local) return remote;
  if (local.updatedAt) {
    const mine = { items: local.items, updatedAt: local.updatedAt };
    return !remote || mine.updatedAt > remote.updatedAt ? mine : remote;
  }
  // 동기화 전부터 이 기기에 있던 목록은 언제 고친 건지 몰라, 버리지 않고 원격 목록에 합친다 (기기마다 한 번)
  const now = new Date().toISOString();
  if (!remote) return { items: local.items, updatedAt: now };
  const extras = local.items.filter((name) => !remote.items.includes(name));
  return extras.length ? { items: [...remote.items, ...extras], updatedAt: now } : remote;
}

/** 원격 목록을 이 기기 것과 합쳐 반영하고, 합친 결과(= 올릴 내용)를 돌려준다. 읽고 쓰는 사이에 끼어드는 입력이 없도록 동기로 처리한다 */
export function syncFridge(remote: FridgeState | undefined): FridgeState | undefined {
  const local = readStoredFridge();
  const merged = mergeFridge(local, remote);
  if (merged && (merged.updatedAt !== local?.updatedAt || !sameItems(merged.items, local.items))) {
    saveFridge(merged.items, 'remote', merged.updatedAt);
  }
  return merged;
}
