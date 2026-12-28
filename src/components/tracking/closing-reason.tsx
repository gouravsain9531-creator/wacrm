"use client";

import { useState } from "react";
import { LOST_REASONS, REASON_HINTS } from "@/lib/tracking/constants";
import { Field, Select, TextInput } from "./ui";

const OTHER = "Other reason";

/** A fixed list, because the exact reason decides what Meta is told. */
export function ClosingReason({ value, onChange }: { value: string; onChange: (reason: string) => void }) {
  const [other, setOther] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <Field label="Reason for closing" required>
        <Select
          value={other ? OTHER : value}
          required
          onChange={(e) => {
            setOther(e.target.value === OTHER);
            onChange(e.target.value === OTHER ? "" : e.target.value);
          }}
        >
          <option value="" disabled>
            Choose
          </option>
          {LOST_REASONS.map((r) => (
            <option key={r}>{r}</option>
          ))}
          <option>{OTHER}</option>
        </Select>
        {!other && REASON_HINTS[value] ? (
          <span className="text-xs font-normal text-muted-foreground">{REASON_HINTS[value]}</span>
        ) : null}
      </Field>
      {other ? (
        <Field label="Write the reason" required>
          <TextInput value={value} onChange={(e) => onChange(e.target.value)} required maxLength={200} />
        </Field>
      ) : null}
    </div>
  );
}
