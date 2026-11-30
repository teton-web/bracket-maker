import { useEffect, useRef, useState } from 'react';

function parseStored<T>(item: string | null, initialValue: T): T {
  if (item === null) {
    return initialValue;
  }
  // Try to parse as JSON first, but fall back to treating as plain value
  try {
    return JSON.parse(item);
  } catch {
    // If JSON.parse fails, treat the stored value as the raw value
    // This handles cases where data was stored without JSON.stringify
    return item as T;
  }
}

/**
 * `onlyIfSaved`: change the value only if it can be saved (otherwise the value changes in
 * this tab even when the write fails). The setter returns whether the write succeeded.
 */
export type SetStoredValue<T> = (value: T | ((val: T) => T), options?: { onlyIfSaved?: boolean }) => boolean;

export function useLocalStorage<T>(key: string, initialValue: T): [T, SetStoredValue<T>] {
  const [storedValue, setStoredValue] = useState<T>(() => {
    if (typeof window === 'undefined') {
      return initialValue;
    }
    try {
      return parseStored(window.localStorage.getItem(key), initialValue);
    } catch (error) {
      console.error(error);
      return initialValue;
    }
  });

  // Follow writes from other tabs, so this tab never writes a stale copy back over them
  // (with cloud sync on, another tab may have just downloaded records)
  const initialValueRef = useRef(initialValue);
  useEffect(() => {
    initialValueRef.current = initialValue;
  });
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return;
      if (event.key !== null && event.key !== key) return;
      try {
        setStoredValue(parseStored(window.localStorage.getItem(key), initialValueRef.current));
      } catch (error) {
        console.error(error);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);

  const setValue: SetStoredValue<T> = (value, options = {}) => {
    try {
      const valueToStore =
        value instanceof Function ? value(storedValue) : value;
      if (!options.onlyIfSaved) setStoredValue(valueToStore);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(key, JSON.stringify(valueToStore));
      }
      if (options.onlyIfSaved) setStoredValue(valueToStore);
      return true;
    } catch (error) {
      console.error(error);
      return false;
    }
  };

  return [storedValue, setValue];
}
