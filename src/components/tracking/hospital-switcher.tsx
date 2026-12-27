"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useHospitals } from "@/hooks/use-hospitals";
import { switchHospital } from "@/lib/tracking/client";
import { ANY_HOSPITAL, remember } from "@/lib/tracking/menu";
import { Select } from "./ui";

/** Which hospital is on screen; a choice only for an owner of several. */
export function HospitalSwitcher() {
  const { hospitals, current, home } = useHospitals();
  const [busy, setBusy] = useState(false);
  if (!current) return null;

  if (hospitals.length < 2) {
    return <p className="mb-3 px-3 text-xs font-medium text-muted-foreground">{current.name}</p>;
  }

  const change = async (id: string) => {
    setBusy(true);
    // Only an owner has several, and the page reloads on the other one.
    remember({ accountId: ANY_HOSPITAL, role: "owner" });
    try {
      await switchHospital(id, home);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not switch hospital");
      setBusy(false);
    }
  };

  return (
    <div className="mb-3">
      <Select
        aria-label="Hospital"
        value={current.id}
        disabled={busy}
        onChange={(e) => void change(e.target.value)}
      >
        {hospitals.map((h) => (
          <option key={h.id} value={h.id}>
            {h.name}
          </option>
        ))}
      </Select>
    </div>
  );
}
