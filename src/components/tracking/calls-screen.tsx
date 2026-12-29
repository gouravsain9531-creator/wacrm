"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { canUseTracking } from "@/lib/auth/roles";
import { tracking } from "@/lib/tracking/client";
import { SOURCES, sourceLabel } from "@/lib/tracking/constants";
import type { Queue, QueueRow, QueueTab } from "@/lib/tracking/types";
import { cn } from "@/lib/utils";
import { LeadPanel } from "./lead-panel";
import { SourceChip } from "./lead-source";
import { Chip, ErrorNote, errorText, Loading, Select, StageBadge, TestBadge, when } from "./ui";

const REFRESH_MS = 30_000;

const TABS: { id: QueueTab; label: string; empty: string }[] = [
  { id: "new", label: "New Leads", empty: "No new leads waiting." },
  { id: "followup", label: "Follow-up Today", empty: "No follow-ups due today." },
  { id: "no_answer", label: "No Answer", empty: "Nobody left to try again." },
  { id: "tomorrow", label: "Coming Tomorrow", empty: "No appointments tomorrow." },
  { id: "visited", label: "After Visit", empty: "No visited patients waiting for an update." },
];

export function CallsScreen() {
  const { accountId, accountRole } = useAuth();
  if (!accountId || !accountRole) return null;
  return (
    <Calls
      key={accountId}
      storageKey={`tracking-open-lead:${accountId}`}
      senior={canUseTracking(accountRole, "postVisit")}
    />
  );
}

function Calls({ storageKey, senior }: { storageKey: string; senior: boolean }) {
  const [tab, setTab] = useState<QueueTab>("new");
  // An open lead survives a refresh or a wander to the inbox, so a caller
  // comes back to the unsaved form instead of losing the patient.
  const [openId, setOpenId] = useState<string | null>(() => sessionStorage.getItem(storageKey));

  const open = (id: string | null) => {
    if (id) sessionStorage.setItem(storageKey, id);
    else sessionStorage.removeItem(storageKey);
    setOpenId(id);
  };

  if (openId) {
    return <LeadPanel key={openId} leadId={openId} senior={senior} onClose={() => open(null)} />;
  }
  return <QueueList tab={tab} onTab={setTab} senior={senior} onOpen={open} />;
}

function QueueList({
  tab,
  onTab,
  senior,
  onOpen,
}: {
  tab: QueueTab;
  onTab: (tab: QueueTab) => void;
  senior: boolean;
  onOpen: (id: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ tab: QueueTab; source: string; queue: Queue; at: number } | null>(null);
  const [source, setSource] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (which: QueueTab, from: string, isCurrent: () => boolean) => {
    try {
      const queue = await tracking<Queue>("queue", { tab: which, source: from });
      if (!isCurrent()) return;
      setLoaded({ tab: which, source: from, queue, at: Date.now() });
      setError(null);
    } catch (err) {
      if (isCurrent()) setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    let current = true;
    const run = () => void load(tab, source, () => current);
    run();
    const timer = setInterval(() => {
      if (!document.hidden) run();
    }, REFRESH_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [tab, source, load]);

  const refresh = async () => {
    setRefreshing(true);
    await load(tab, source, () => true);
    setRefreshing(false);
  };

  const counts = loaded?.queue.counts;
  const rows = loaded?.tab === tab && loaded.source === source ? loaded.queue.rows : null;
  const tabs = TABS.filter((t) => t.id !== "visited" || senior);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <div role="tablist" aria-label="Call queues" className="grid grid-cols-2 gap-2 sm:flex">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => onTab(t.id)}
            className={cn(
              "flex min-h-11 flex-1 items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm font-medium transition-colors",
              tab === t.id
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
            <span
              className={cn(
                "min-w-6 rounded-full px-1.5 py-0.5 text-center text-xs font-semibold tabular-nums",
                t.id === "new" && counts?.late_new
                  ? "bg-red-600 text-white"
                  : "bg-muted text-foreground",
              )}
            >
              {counts?.[t.id] ?? "–"}
            </span>
          </button>
        ))}
      </div>

      <Select
        aria-label="Source"
        className="sm:w-56 sm:self-start"
        value={source}
        onChange={(e) => setSource(e.target.value)}
      >
        <option value="">All sources</option>
        {[...SOURCES, "Google", "Reception-Digital"].map((s) => (
          <option key={s} value={s}>
            {sourceLabel(s)}
          </option>
        ))}
      </Select>

      {counts?.late_new ? (
        <ErrorNote>
          {counts.late_new === 1
            ? "1 new lead has waited more than 15 minutes for a call."
            : `${counts.late_new} new leads have waited more than 15 minutes for a call.`}
        </ErrorNote>
      ) : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}

      {rows ? (
        <ul className="flex flex-col gap-2">
          {rows.map((row) => (
            <li key={row.id}>
              <QueueItem row={row} tab={tab} now={loaded!.at} onOpen={() => onOpen(row.id)} />
            </li>
          ))}
          {rows.length === 0 ? (
            <li className="rounded-xl border border-dashed border-border py-12 text-center text-sm text-muted-foreground">
              {source ? `Nobody from ${sourceLabel(source)} in this list.` : TABS.find((t) => t.id === tab)!.empty}
            </li>
          ) : null}
        </ul>
      ) : error ? null : (
        <Loading />
      )}

      <Button
        variant="outline"
        className="h-10 self-center"
        onClick={() => void refresh()}
        disabled={refreshing}
      >
        <RefreshCw className={cn(refreshing && "animate-spin")} />
        Refresh
      </Button>
    </div>
  );
}

function QueueItem({
  row,
  tab,
  now,
  onOpen,
}: {
  row: QueueRow;
  tab: QueueTab;
  now: number;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl border p-4 text-left transition-colors",
        row.is_late
          ? "border-red-500/60 bg-red-500/10 hover:bg-red-500/15"
          : "border-border bg-card hover:bg-muted",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-semibold">{row.patient_name ?? "Name not known"}</span>
          <SourceChip source={row.source} />
          {row.is_test ? <TestBadge /> : null}
          {tab === "new" ? null : <StageBadge stage={row.stage} />}
          {row.tags.map((tag) => (
            <Chip key={tag} className="border-border text-muted-foreground">
              {tag}
            </Chip>
          ))}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {[row.lead_code, row.mobile_masked, row.department]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {row.problem ? <p className="mt-1 truncate text-sm">{row.problem}</p> : null}
        <p
          className={cn(
            "mt-1 text-sm",
            row.is_late ? "font-semibold text-red-700 dark:text-red-300" : "text-muted-foreground",
          )}
        >
          {timing(row, tab, now)}
        </p>
      </div>
      <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
    </button>
  );
}

function timing(row: QueueRow, tab: QueueTab, now: number): string {
  if (tab === "new") return `Waiting ${duration(now - new Date(row.created_at).getTime())}`;
  if (tab === "tomorrow") return `Appointment ${when(row.scheduled_at)}`;
  if (tab === "visited") return `Arrived ${when(row.arrived_at)}`;
  const calls = `${row.call_count} ${row.call_count === 1 ? "call" : "calls"}`;
  const last = tab === "no_answer" && row.last_outcome ? `${row.last_outcome} · ` : "";
  return `${last}${calls} · Next ${when(row.next_action_at)}`;
}

function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
