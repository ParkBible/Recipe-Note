import type { ChangeSource } from './db';

/**
 * 냉장고 재료 목록. 이 기기 localStorage 에 두고, 동기화 때는 재료마다 나중에 넣거나 뺀 쪽이 이긴다.
 * 뺀 재료도 기록(present: false)으로 남겨, 다른 기기 목록과 합칠 때 되살아나지 않게 한다.
 * 두 기기에서 서로 다른 재료를 고쳐도 둘 다 남는다.
 */

const ENTRIES_KEY = 'fridge:entries';
// 재료별 기록 전 형식. 같은 브라우저에 예전 화면이 떠 있어도 목록이 맞게 보이도록 계속 같이 쓴다
const ITEMS_KEY = 'fridge';
// 목록 전체에 시각 하나만 붙이던 형식 (읽기만 한다)
const LEGACY_UPDATED_AT_KEY = 'fridge:updatedAt';
// 언제 넣었는지 모르는 예전 목록의 시각. 어떤 기록보다 이르다
const UNKNOWN_TIME = new Date(0).toISOString();
/** 뺀 재료 기록은 이 기간이 지나면 정리한다 */
const REMOVED_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export const DEFAULT_FRIDGE = ['계란', '대파', '토마토', '김치', '밥'];

export interface FridgeEntry {
  name: string;
  present: boolean;
  /** ISO 8601. 마지막으로 넣거나 뺀 시각 */
  at: string;
}

export interface FridgeState {
  entries: FridgeEntry[];
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string');

const isEntry = (value: unknown): value is FridgeEntry => {
  const v = value as Partial<FridgeEntry> | null;
  return typeof v?.name === 'string' && typeof v.present === 'boolean' && typeof v.at === 'string';
};

const fromList = (items: string[], at: string): FridgeEntry[] => items.map((name) => ({ name, present: true, at }));

/** 드라이브 파일의 냉장고 값. 목록 전체에 시각 하나를 붙이던 형식도 받는다 */
export function parseFridge(value: unknown): FridgeState | undefined {
  const v = value as { entries?: unknown; items?: unknown; updatedAt?: unknown } | null;
  if (Array.isArray(v?.entries)) return { entries: v.entries.filter(isEntry) };
  if (isStringArray(v?.items) && typeof v.updatedAt === 'string') return { entries: fromList(v.items, v.updatedAt) };
  return undefined;
}

const sameItems = (a: string[], b: string[]) => a.length === b.length && a.every((name, i) => name === b[i]);

/** 이 기기의 재료 기록. 저장된 게 없으면 null. 예전엔 냉장고 화면을 열기만 해도 기본 재료가 저장돼서, 그대로면 고친 적 없는 것으로 본다 */
export function readFridgeEntries(): FridgeEntry[] | null {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(ENTRIES_KEY) ?? 'null');
    if (Array.isArray(entries)) return entries.filter(isEntry);
    const items: unknown = JSON.parse(localStorage.getItem(ITEMS_KEY) ?? 'null');
    if (!isStringArray(items)) return null;
    const updatedAt = localStorage.getItem(LEGACY_UPDATED_AT_KEY);
    if (!updatedAt && sameItems(items, DEFAULT_FRIDGE)) return null;
    return fromList(items, updatedAt ?? UNKNOWN_TIME);
  } catch {
    return null;
  }
}

/** 화면에 보일 재료. 기록이 없으면 기본 재료 */
export const fridgeItems = (entries: FridgeEntry[] | null) =>
  entries ? entries.filter((e) => e.present).map((e) => e.name) : DEFAULT_FRIDGE;

const listeners = new Set<(source: ChangeSource) => void>();

/** 냉장고 목록이 바뀌면 알림. local = 이 기기에서 고침, remote = 동기화로 다른 기기 목록이 들어옴 */
export function onFridgeChanged(listener: (source: ChangeSource) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function saveEntries(entries: FridgeEntry[], source: ChangeSource) {
  try {
    localStorage.setItem(ENTRIES_KEY, JSON.stringify(entries));
    localStorage.setItem(ITEMS_KEY, JSON.stringify(fridgeItems(entries)));
    localStorage.removeItem(LEGACY_UPDATED_AT_KEY);
  } catch {
    /* 저장소 접근 불가면 이번 화면에서만 유지된다 */
  }
  listeners.forEach((l) => l(source));
}

/** 화면에서 고친 목록을 저장한다. 새로 넣은 재료와 뺀 재료에만 지금 시각을 붙인다 */
export function saveFridgeItems(next: string[]) {
  const now = new Date().toISOString();
  const current = readFridgeEntries() ?? [];
  const byName = new Map(current.map((e) => [e.name, e]));
  const kept = new Set(next);
  const entries: FridgeEntry[] = next.map((name) => {
    const prev = byName.get(name);
    return prev?.present ? prev : { name, present: true, at: now };
  });
  for (const e of current) {
    if (!kept.has(e.name)) entries.push(e.present ? { name: e.name, present: false, at: now } : e);
  }
  saveEntries(entries, 'local');
}

export function clearFridge() {
  try {
    localStorage.removeItem(ENTRIES_KEY);
    localStorage.removeItem(ITEMS_KEY);
    localStorage.removeItem(LEGACY_UPDATED_AT_KEY);
  } catch {
    /* noop */
  }
  listeners.forEach((l) => l('remote'));
}

export function mergeFridge(
  local: FridgeEntry[] | null,
  remote: FridgeState | undefined,
  now: number = Date.now(),
): FridgeState | undefined {
  if (!local && !remote) return undefined;
  // 이 기기 순서를 지키고, 다른 기기에만 있는 재료는 뒤에 붙인다
  const merged = new Map<string, FridgeEntry>();
  for (const e of [...(local ?? []), ...(remote?.entries ?? [])]) {
    const prev = merged.get(e.name);
    // 같은 시각이면 있는 쪽을 남긴다 (예전 목록끼리 합칠 때 재료를 잃지 않게)
    if (!prev || e.at > prev.at || (e.at === prev.at && e.present && !prev.present)) merged.set(e.name, e);
  }
  const cutoff = new Date(now - REMOVED_TTL_MS).toISOString();
  return { entries: [...merged.values()].filter((e) => e.present || e.at >= cutoff) };
}

/** 원격 목록을 이 기기 것과 합쳐 반영하고, 합친 결과(= 올릴 내용)를 돌려준다. 읽고 쓰는 사이에 끼어드는 입력이 없도록 동기로 처리한다 */
export function syncFridge(remote: FridgeState | undefined): FridgeState | undefined {
  const local = readFridgeEntries();
  const merged = mergeFridge(local, remote);
  if (merged && JSON.stringify(merged.entries) !== JSON.stringify(local)) saveEntries(merged.entries, 'remote');
  return merged;
}
