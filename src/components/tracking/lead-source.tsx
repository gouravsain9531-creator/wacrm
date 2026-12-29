"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { tracking } from "@/lib/tracking/client";
import { SOURCES, sourceLabel } from "@/lib/tracking/constants";
import { Chip, ErrorNote, errorText, Select } from "./ui";

export function SourceChip({ source }: { source: string }) {
  return <Chip className="border-primary/40 bg-primary/10 text-foreground">{sourceLabel(source)}</Chip>;
}

/** Shows where the patient came from and lets staff correct it. */
export function LeadSource({
  leadId,
  source,
  onSaved,
}: {
  leadId: string;
  source: string;
  onSaved: (source: string) => void;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await tracking<{ source: string }>("set-source", { lead_id: leadId, source: choice });
      onSaved(saved.source);
      setChoice(null);
      toast.success(`Source is now ${saved.source}`);
    } catch (err) {
      setError(errorText(err));
    }
    setSaving(false);
  };

  if (choice === null) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">Source</span>
        <SourceChip source={source} />
        <Button
          type="button"
          variant="outline"
          className="h-9"
          onClick={() => setChoice((SOURCES as readonly string[]).includes(source) ? source : "")}
        >
          Change source
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="Source"
          className="w-full sm:w-48"
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
        >
          {choice ? null : <option value="">Choose the source</option>}
          {SOURCES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </Select>
        <Button
          type="button"
          className="h-10"
          disabled={saving || !choice || choice === source}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save source"}
        </Button>
        <Button type="button" variant="outline" className="h-10" disabled={saving} onClick={() => setChoice(null)}>
          Cancel
        </Button>
      </div>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
    </div>
  );
}
