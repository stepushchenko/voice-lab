import { useEffect } from "react";

/** Auto-clears transient UI feedback messages after a timeout (default 10s). */
export function useAutoDismiss(value: string | null, onClear: () => void, delayMs = 10_000): void {
  useEffect(() => {
    if (!value) return;
    const id = globalThis.setTimeout(onClear, delayMs);
    return () => globalThis.clearTimeout(id);
  }, [value, onClear, delayMs]);
}
