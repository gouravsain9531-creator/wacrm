"use client";

import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { homePath } from "@/lib/auth/roles";
import { canOpenPage, isTracked, parseRemembered, readRemembered, remember } from "@/lib/tracking/menu";
import type { Hospital } from "@/lib/tracking/types";

interface HospitalsValue {
  hospitals: Hospital[];
  current: Hospital | null;
  /** True until the list is known; the tracking pages wait for it. */
  loading: boolean;
  /** Whether the signed-in role has any use for this page. */
  canOpen: (pathname: string) => boolean;
  /** Where this role starts. */
  home: string;
}

const HospitalsContext = createContext<HospitalsValue>({
  hospitals: [],
  current: null,
  loading: false,
  canOpen: () => true,
  home: "/dashboard",
});

const noSubscription = () => () => {};

export function HospitalsProvider({ children }: { children: ReactNode }) {
  const { accountId, accountRole } = useAuth();
  // Remembers which account the answer belongs to, so a new account reads
  // as "loading" straight away instead of showing the old list.
  // `hospitals` is null when the request failed.
  const [loaded, setLoaded] = useState<{ accountId: string; hospitals: Hospital[] | null } | null>(null);
  const stored = useSyncExternalStore(noSubscription, readRemembered, () => null);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    void (async () => {
      let hospitals: Hospital[] | null = null;
      try {
        const res = await fetch("/api/hospitals", { cache: "no-store" });
        if (res.ok) hospitals = ((await res.json()) as { hospitals: Hospital[] }).hospitals;
      } catch (err) {
        console.error("[hospitals] could not load:", err);
      }
      if (!cancelled) setLoaded({ accountId, hospitals });
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  useEffect(() => {
    if (!accountId || !accountRole || loaded?.accountId !== accountId || !loaded.hospitals) return;
    const isHospital = loaded.hospitals.some((h) => h.is_current);
    remember(isHospital ? { accountId, role: accountRole } : null);
  }, [accountId, accountRole, loaded]);

  const value = useMemo<HospitalsValue>(() => {
    const ready = !!accountId && loaded?.accountId === accountId;
    const answer = ready ? loaded.hospitals : null;
    const hospitals = answer ?? [];
    const current = hospitals.find((h) => h.is_current) ?? null;
    const state = {
      accountId,
      role: accountRole,
      isHospital: answer && !!current,
      remembered: parseRemembered(stored),
    };
    return {
      hospitals,
      current,
      loading: !!accountId && !ready,
      canOpen: (pathname) => canOpenPage(state, pathname),
      home: accountRole && isTracked(state) ? homePath(accountRole) : "/dashboard",
    };
  }, [accountId, accountRole, loaded, stored]);

  return <HospitalsContext.Provider value={value}>{children}</HospitalsContext.Provider>;
}

export function useHospitals(): HospitalsValue {
  return useContext(HospitalsContext);
}
