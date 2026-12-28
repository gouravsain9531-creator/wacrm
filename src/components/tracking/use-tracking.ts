"use client";

import { useCallback, useEffect, useState } from "react";
import { tracking } from "@/lib/tracking/client";
import { errorText } from "./ui";

/** Load one answer for a screen, and again on `reload`. */
export function useTracking<T>(action: string, body?: Record<string, unknown>) {
  const key = JSON.stringify(body ?? {});
  const [state, setState] = useState<{ key: string; data?: T; error?: string } | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let current = true;
    tracking<T>(action, JSON.parse(key))
      .then((data) => current && setState({ key, data }))
      .catch((err) => current && setState({ key, error: errorText(err) }));
    return () => {
      current = false;
    };
  }, [action, key, turn]);

  const reload = useCallback(() => setTurn((n) => n + 1), []);
  const shown = state?.key === key ? state : null;
  return { data: shown?.data, error: shown?.error, reload };
}
