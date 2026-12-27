"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { canOpenPath, homePath } from "@/lib/auth/roles";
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

const TRACKING_PAGES = ["/tracking", "/calls", "/reception"];

export function HospitalsProvider({ children }: { children: ReactNode }) {
  const { accountId, accountRole } = useAuth();
  // Remembers which account the answer belongs to, so a new account reads
  // as "loading" straight away instead of showing the old list.
  const [loaded, setLoaded] = useState<{ accountId: string; hospitals: Hospital[] } | null>(null);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    void (async () => {
      let hospitals: Hospital[] = [];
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

  const value = useMemo<HospitalsValue>(() => {
    const ready = !!accountId && loaded?.accountId === accountId;
    const hospitals = ready ? loaded.hospitals : [];
    const current = hospitals.find((h) => h.is_current) ?? null;
    // An account that is not a hospital keeps the plain CRM, except that
    // reception never had any CRM pages to begin with.
    const tracked = !!current || accountRole === "reception";
    return {
      hospitals,
      current,
      loading: !!accountId && !ready,
      canOpen: (pathname) => {
        if (!accountRole) return true;
        const isTracking = TRACKING_PAGES.some(
          (page) => pathname === page || pathname.startsWith(`${page}/`),
        );
        if (isTracking) return tracked && canOpenPath(accountRole, pathname);
        // Until the list is in, hold staff back rather than flash a CRM page.
        if (!tracked && ready) return true;
        return canOpenPath(accountRole, pathname);
      },
      home: accountRole && tracked ? homePath(accountRole) : "/dashboard",
    };
  }, [accountId, accountRole, loaded]);

  return <HospitalsContext.Provider value={value}>{children}</HospitalsContext.Provider>;
}

export function useHospitals(): HospitalsValue {
  return useContext(HospitalsContext);
}
