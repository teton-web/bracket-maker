import { useCallback, useEffect, useRef, useState } from 'react';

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

function readStored<T>(key: string, initialValue: T): T {
  if (typeof window === 'undefined') {
    return initialValue;
  }
  try {
    return parseStored(window.localStorage.getItem(key), initialValue);
  } catch (error) {
    console.error(error);
    return initialValue;
  }
}

/**
 * `onlyIfSaved`: change the value only if it can be saved (otherwise the value changes in
 * this tab even when the write fails). The setter returns whether the write succeeded.
 */
export type SetStoredValue<T> = (value: T | ((val: T) => T), options?: { onlyIfSaved?: boolean }) => boolean;

export function useLocalStorage<T>(
  key: string,
  initialValue: T
): [T, SetStoredValue<T>, () => void] {
  const [entry, setEntry] = useState<{ key: string; value: T }>(() => ({
    key,
    value: readStored(key, initialValue),
  }));

  // When the key changes (e.g. switching between guest and account working copies),
  // read the new key synchronously before paint.
  if (entry.key !== key) {
    setEntry({ key, value: readStored(key, initialValue) });
  }

  const storedValue = entry.key === key ? entry.value : readStored(key, initialValue);

  // Follow writes from other tabs, so this tab never writes a stale copy back over them
  // (with cloud sync on, another tab may have just downloaded records)
  const initialValueRef = useRef(initialValue);
  const entryRef = useRef(entry);
  useEffect(() => {
    initialValueRef.current = initialValue;
    entryRef.current = entry;
  });

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return;
      if (event.key !== null && event.key !== key) return;
      const next = { key, value: readStored(key, initialValueRef.current) };
      entryRef.current = next;
      setEntry(next);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);

  const setValue: SetStoredValue<T> = useCallback(
    (value, options = {}) => {
      try {
        const currentValue =
          entryRef.current.key === key
            ? entryRef.current.value
            : readStored(key, initialValueRef.current);
        const valueToStore =
          value instanceof Function ? value(currentValue) : value;
        if (!options.onlyIfSaved) {
          const next = { key, value: valueToStore };
          entryRef.current = next;
          setEntry(next);
        }
        if (typeof window !== 'undefined') {
          window.localStorage.setItem(key, JSON.stringify(valueToStore));
        }
        if (options.onlyIfSaved) {
          const next = { key, value: valueToStore };
          entryRef.current = next;
          setEntry(next);
        }
        return true;
      } catch (error) {
        console.error(error);
        return false;
      }
    },
    [key]
  );

  const reload = useCallback(() => {
    const next = { key, value: readStored(key, initialValueRef.current) };
    entryRef.current = next;
    setEntry(next);
  }, [key]);

  return [storedValue, setValue, reload];
}
