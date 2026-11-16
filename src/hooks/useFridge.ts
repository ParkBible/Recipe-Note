import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_FRIDGE, onFridgeChanged, readStoredFridge, saveFridge } from '@/data/fridge';

const currentItems = () => readStoredFridge()?.items ?? DEFAULT_FRIDGE;

/** 냉장고 재료 목록. 고치면 이 기기에 저장하고 동기화를 걸며, 다른 기기 목록이 들어오면 화면도 바꾼다 */
export function useFridge() {
  const [items, setItems] = useState<string[]>(currentItems);

  useEffect(
    () =>
      onFridgeChanged((source) => {
        if (source === 'remote') setItems(currentItems());
      }),
    [],
  );

  const update = useCallback((next: string[]) => {
    setItems(next);
    saveFridge(next, 'local');
  }, []);

  return [items, update] as const;
}
