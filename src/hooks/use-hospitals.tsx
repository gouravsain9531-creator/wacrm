"use client";

import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { homePath } from "@/lib/auth/roles";
import { canOpenPage, isTracked, parseRemembered, readRemembered, remember } from "@/lib/tracking/menu";
import { startEarly } from "@/lib/tracking/client";
import type { Hospital } from "@/lib/tracking/types";

interface HospitalsValue {
  hospitals: Hospital[];
  current: Hospital | null;
  /** True until the list is known; the tracking pages wait for it. */
  loading: boolean;
  /** The role is not in yet, but the last visit in this browser knew one. */
  roleRemembered: boolean;
  /** Whether the signed-in role has any use for this page. */
  canOpen: (pathname: string) => boolean;
  /** Where this role starts. */
  home: string;
}

const HospitalsContext = createContext<HospitalsValue>({
  hospitals: [],
  current: null,
  loading: false,
  roleRemembered: false,
  canOpen: () => true,
  home: "/dashboard",
});

const noSubscription = () => () => {};

export function HospitalsProvider({ children }: { children: ReactNode }) {
  const { user, accountId, accountRole } = useAuth();
  const userId = user?.id;
  // Remembers which account the answer belongs to, so a new account reads
  // as "loading" straight away instead of showing the old list.
  // Both are null when the request failed.
  const [loaded, setLoaded] = useState<
    { accountId: string; hospitals: Hospital[] } | { accountId: null; hospitals: null } | null
  >(null);
  const stored = useSyncExternalStore(noSubscription, readRemembered, () => null);

  // The answer is about another account: this person was moved.
  const movedTo = accountId && loaded?.accountId && loaded.accountId !== accountId ? accountId : null;

  // Starts with the session, side by side with the profile.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void (async () => {
      let next: typeof loaded = { accountId: null, hospitals: null };
      try {
        const res = await fetch("/api/hospitals", { cache: "no-store" });
        if (res.ok) {
          const body = (await res.json()) as { account_id: string; hospitals: Hospital[] };
          next = { accountId: body.account_id, hospitals: body.hospitals };
        }
      } catch (err) {
        console.error("[hospitals] could not load:", err);
      }
      if (!cancelled) setLoaded(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, movedTo]);

  useEffect(() => {
    if (userId && readRemembered()) startEarly(window.location.pathname);
  }, [userId]);

  useEffect(() => {
    if (!accountId || !accountRole || loaded?.accountId !== accountId || !loaded.hospitals) return;
    const isHospital = loaded.hospitals.some((h) => h.is_current);
    remember(isHospital ? { accountId, role: accountRole } : null);
  }, [accountId, accountRole, loaded]);

  const value = useMemo<HospitalsValue>(() => {
    const ready =
      !!accountId && !!loaded && (loaded.accountId === null || loaded.accountId === accountId);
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
      roleRemembered: !accountRole && !!state.remembered,
      canOpen: (pathname) => canOpenPage(state, pathname),
      home: accountRole && isTracked(state) ? homePath(accountRole) : "/dashboard",
    };
  }, [accountId, accountRole, loaded, stored]);

  return <HospitalsContext.Provider value={value}>{children}</HospitalsContext.Provider>;
}

export function useHospitals(): HospitalsValue {
  return useContext(HospitalsContext);
}
