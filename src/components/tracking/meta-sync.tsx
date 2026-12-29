"use client";

import { useState } from "react";
import { RotateCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { tracking } from "@/lib/tracking/client";
import { META_EVENTS, sourceLabel } from "@/lib/tracking/constants";
import type { MetaMode, MetaSync as Sync } from "@/lib/tracking/types";
import { Heading, Table } from "./reports";
import { Chip, ErrorNote, errorText, Loading, Panel, TestBadge, when } from "./ui";
import { useTracking } from "./use-tracking";

const MODES: Record<MetaMode, string> = {
  off: "Sending is off. Outcomes wait here for up to 7 days, then Meta no longer takes them.",
  test: "Test mode. Only TEST leads are sent, with the test event code.",
  live: "Live. Outcomes of real leads are sent; TEST leads are not.",
};

type Status = Sync["leads"][number]["events"][number]["status"];
const STATUS: Record<Status, { label: string; style: string }> = {
  sent: {
    label: "sent",
    style: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  pending: {
    label: "pending",
    style: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  sending: {
    label: "sending",
    style: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  failed: { label: "failed", style: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300" },
  skipped: { label: "not sent", style: "border-border bg-muted text-muted-foreground" },
};

const ORDER = Object.keys(META_EVENTS);

export function MetaSync() {
  const { data, error, reload } = useTracking<Sync>("meta-sync");
  const [busy, setBusy] = useState(false);

  const retry = async () => {
    setBusy(true);
    try {
      const { retried } = await tracking<{ retried: number }>("meta-retry");
      toast.success(`Trying ${retried} again. Refresh in a moment to see the result.`);
      reload();
    } catch (err) {
      toast.error(errorText(err));
    }
    setBusy(false);
  };

  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <Loading />;
  const counts = new Map(data.events.map((e) => [e.event_name, e]));

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm">{MODES[data.mode]}</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" className="h-10" onClick={reload}>
            Refresh
          </Button>
          <Button className="h-10" disabled={busy || !data.can_retry} onClick={() => void retry()}>
            <RotateCw /> Retry failed ({data.can_retry})
          </Button>
        </div>
      </div>

      <Panel className="p-0">
        <Heading title="Sent to Meta, by stage" note="Each outcome goes once per lead" />
        <Table
          head={["Outcome", "Sent", "Pending", "Failed", "No Meta ID or too old"]}
          rows={Object.entries(META_EVENTS).map(([name, label]) => {
            const c = counts.get(name);
            return [label, c?.sent ?? 0, c?.pending ?? 0, c?.failed ?? 0, c?.skipped ?? 0];
          })}
        />
      </Panel>

      {data.forms.length ? (
        <Panel>
          <h3 className="font-semibold">Meta form leads not fetched yet</h3>
          <ul className="mt-2 text-sm">
            {data.forms.map((f) => (
              <li key={f.leadgen_id} className="border-b border-border py-2 last:border-0">
                <span className="font-medium">Form lead {f.leadgen_id}</span> · {f.status} ·{" "}
                {when(f.created_at)}
                {f.last_error ? (
                  <p className="break-words text-red-700 dark:text-red-300">{f.last_error}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel>
        <h3 className="font-semibold">By lead</h3>
        <p className="text-sm text-muted-foreground">Leads with a failure first, then the latest. Up to 100.</p>
        {data.leads.length ? (
          <ul className="mt-2">
            {data.leads.map((lead) => {
              const internal = lead.events.every((e) => e.status === "skipped");
              const errors = [...new Set(lead.events.flatMap((e) => (e.error && e.status !== "skipped" ? [e.error] : [])))];
              return (
                <li key={lead.lead_code} className="border-b border-border py-3 last:border-0">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">{lead.lead_code}</span>
                    {lead.is_test ? <TestBadge /> : null}
                    <span className="text-muted-foreground">{sourceLabel(lead.source)}</span>
                  </div>
                  {internal ? (
                    <p className="mt-1 text-sm text-muted-foreground">
                      {[...new Set(lead.events.map((e) => e.error))].join(". ")}
                    </p>
                  ) : (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {lead.events
                        .toSorted((a, b) => ORDER.indexOf(a.name) - ORDER.indexOf(b.name))
                        .map((e) => (
                        <Chip key={e.name} className={STATUS[e.status].style}>
                          <span title={e.error ?? (e.sent_at ? `Sent ${when(e.sent_at)}` : undefined)}>
                            {META_EVENTS[e.name] ?? e.name}: {STATUS[e.status].label}
                            {e.test ? " (test)" : ""}
                          </span>
                        </Chip>
                      ))}
                    </div>
                  )}
                  {errors.map((text) => (
                    <p key={text} className="mt-1 break-words text-sm text-red-700 dark:text-red-300">
                      {text}
                    </p>
                  ))}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">No outcomes yet.</p>
        )}
      </Panel>
    </div>
  );
}
