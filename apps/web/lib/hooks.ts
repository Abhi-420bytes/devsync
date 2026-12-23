'use client';
import { useCallback, useEffect, useRef, useState } from 'react';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The id after `segment` in the address bar. Pages for ids are exported once (as `_`), so the id is read in the
 * browser after mount; reading it during render would not match the exported HTML.
 * undefined: not read yet; null: no valid id.
 */
export function usePathId(segment: string): string | null | undefined {
  const [id, setId] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const parts = window.location.pathname.split('/');
    const i = parts.indexOf(segment);
    const v = i >= 0 ? parts[i + 1] : undefined;
    setId(v && UUID.test(v) ? v.toLowerCase() : null);
  }, [segment]);
  return id;
}

/** A query parameter, read after mount. */
export function useQueryParam(name: string): string | null | undefined {
  const [v, setV] = useState<string | null | undefined>(undefined);
  useEffect(() => setV(new URLSearchParams(window.location.search).get(name)), [name]);
  return v;
}

export interface Loaded<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  reload: () => void;
}

/** Load data when `ready`; reload on demand (or live). Keeps the last data while reloading. */
export function useLoad<T>(fn: () => Promise<T>, deps: readonly unknown[], ready = true): Loaded<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    if (!ready) return;
    let live = true;
    setLoading(true);
    fnRef.current().then(
      (d) => { if (live) { setData(d); setError(null); setLoading(false); } },
      (e: unknown) => { if (live) { setError(e); setLoading(false); } },
    );
    return () => { live = false; };
  }, [ready, tick, ...deps]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

/**
 * Live refresh (local target): the daemon's event stream says when the project changed; `onChange` runs then
 * (at most every 500 ms).
 */
export function useLive(projectId: string | null | undefined, onChange: () => void): boolean {
  const [connected, setConnected] = useState(false);
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    if (!projectId || typeof EventSource === 'undefined') return;
    const es = new EventSource(`/api/stream?projectId=${encodeURIComponent(projectId)}`, { withCredentials: true });
    let timer: ReturnType<typeof setTimeout> | null = null;
    es.addEventListener('ready', () => setConnected(true));
    es.addEventListener('change', () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; cb.current(); }, 500);
    });
    es.onerror = () => setConnected(false);
    return () => {
      if (timer) clearTimeout(timer);
      es.close();
    };
  }, [projectId]);
  return connected;
}
