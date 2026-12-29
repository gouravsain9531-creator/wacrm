"use client";

import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { canUseTracking, type AccountRole } from "@/lib/auth/roles";
import { sourceLabel, withEverySource } from "@/lib/tracking/constants";
import { downloadExport, switchHospital, tracking } from "@/lib/tracking/client";
import type { AuditRow, Counts, Dashboard } from "@/lib/tracking/types";
import { cn } from "@/lib/utils";
import { facebookResult } from "./facebook-page";
import { MetaSync } from "./meta-sync";
import { Reports } from "./reports";
import { Setup } from "./setup";
import { ErrorNote, errorText, Loading, Panel, TestBadge, when } from "./ui";

const TABS = [
  { id: "overview", label: "Overview", area: "dashboard" },
  { id: "reports", label: "Reports", area: "reports" },
  { id: "meta", label: "Meta sync", area: "reports" },
  { id: "setup", label: "Setup", area: "setup" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const METRICS: { key: keyof Counts; label: string; hint: string }[] = [
  { key: "leads", label: "Leads", hint: "Created" },
  { key: "contacted", label: "Contacted", hint: "Someone spoke to the patient" },
  { key: "appointments", label: "Appointments", hint: "Appointment booked" },
  { key: "visited", label: "Visited", hint: "Arrived at the hospital" },
  { key: "lost", label: "Lost", hint: "Lost or disqualified" },
];

export function DashboardScreen() {
  const { accountId, accountRole } = useAuth();
  if (!accountId || !accountRole) return null;
  return <HospitalDashboard key={accountId} role={accountRole} />;
}

function HospitalDashboard({ role }: { role: AccountRole }) {
  const [data, setData] = useState<Dashboard | null>(null);
  const [audit, setAudit] = useState<AuditRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>(() =>
    // Back from Facebook: go on where the owner left.
    facebookResult() && canUseTracking(role, "setup") ? "setup" : "overview",
  );
  const tabs = TABS.filter((t) => canUseTracking(role, t.area));
  const seesAudit = canUseTracking(role, "audit");

  useEffect(() => {
    let current = true;
    tracking<Dashboard>("dashboard")
      .then((d) => current && setData(d))
      .catch((err) => current && setError(errorText(err)));
    if (seesAudit) {
      tracking<AuditRow[]>("audit")
        .then((rows) => current && setAudit(rows))
        .catch((err) => current && setError(errorText(err)));
    }
    return () => {
      current = false;
    };
  }, [seesAudit]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      toast.error(errorText(err));
    }
    setBusy(false);
  };

  if (error && !data) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <Loading />;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xl font-semibold">{data.hospital.name}</h2>
          {data.hospital.is_test ? <TestBadge /> : null}
        </div>
        {canUseTracking(role, "export") ? (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className="h-10"
              disabled={busy}
              onClick={() =>
                void run(() => downloadExport({ hospital_id: data.hospital.id }, data.hospital.name))
              }
            >
              <Download /> Export this hospital
            </Button>
            {data.hospitals.length > 1 ? (
              <Button
                variant="outline"
                className="h-10"
                disabled={busy}
                onClick={() => void run(() => downloadExport({ all: true }, "all hospitals"))}
              >
                <Download /> Export all hospitals
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {tabs.length > 1 ? (
        <nav aria-label="Hospital dashboard" className="flex gap-1 overflow-x-auto border-b border-border">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-current={tab === t.id ? "page" : undefined}
              onClick={() => setTab(t.id)}
              className={cn(
                "min-h-11 shrink-0 border-b-2 px-3 text-sm font-medium",
                tab === t.id
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.label}
            </button>
          ))}
        </nav>
      ) : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {tab === "reports" ? <Reports /> : null}
      {tab === "meta" ? <MetaSync /> : null}
      {tab === "setup" ? <Setup /> : null}
      {tab === "overview" ? (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {METRICS.map((m) => (
              <Panel key={m.key} title={m.hint}>
                <dt className="text-sm text-muted-foreground">{m.label} today</dt>
                <dd className="mt-1 text-3xl font-semibold tabular-nums">{data.today[m.key]}</dd>
                <dd className="mt-1 text-sm text-muted-foreground tabular-nums">
                  {data.total[m.key]} in total
                </dd>
              </Panel>
            ))}
          </dl>

          {data.hospitals.length > 1 ? (
            <CountsTable
              title="Your hospitals"
              first="Hospital"
              note="Today / total"
              rows={data.hospitals.map((h) => ({
                key: h.id,
                name: h.name,
                action: h.is_current ? null : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run(() => switchHospital(h.id, "/tracking"))}
                  >
                    Open
                  </Button>
                ),
                cell: (k) => `${h.today[k]} / ${h.total[k]}`,
              }))}
            />
          ) : null}

          <CountsTable
            title="By source"
            first="Source"
            note="All time"
            rows={withEverySource(
              data.sources,
              (s) => s.source,
              (source) => ({ source, leads: 0, contacted: 0, appointments: 0, visited: 0, lost: 0 }),
            ).map((s) => ({
              key: s.source,
              name: sourceLabel(s.source),
              action: null,
              cell: (k) => String(s[k]),
            }))}
          />

          {seesAudit ? <AuditList rows={audit} /> : null}
        </>
      ) : null}
    </div>
  );
}

function CountsTable({
  title,
  first,
  note,
  empty,
  rows,
}: {
  title: string;
  first: string;
  note: string;
  empty?: string;
  rows: {
    key: string;
    name: string;
    action: React.ReactNode;
    cell: (key: keyof Counts) => string;
  }[];
}) {
  return (
    <Panel className="p-0">
      <div className="flex items-baseline justify-between gap-2 px-4 pt-4">
        <h3 className="font-semibold">{title}</h3>
        <span className="text-xs text-muted-foreground">{note}</span>
      </div>
      {rows.length ? (
        <div className="overflow-x-auto p-3 sm:p-4">
          <table className="w-full text-xs sm:text-sm">
            <thead>
              <tr className="border-b border-border text-[11px] text-muted-foreground sm:text-xs">
                <th scope="col" className="py-2 pr-3 text-left font-medium">{first}</th>
                {METRICS.map((m) => (
                  <th key={m.key} scope="col" className="px-1 py-2 text-right font-medium sm:px-2">
                    {m.key === "appointments" ? (
                      <>
                        <span className="sm:hidden">Appts</span>
                        <span className="hidden sm:inline">{m.label}</span>
                      </>
                    ) : (
                      m.label
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-b border-border last:border-0">
                  <th scope="row" className="py-2 pr-3 text-left font-medium">
                    <span className="flex flex-wrap items-center gap-2">
                      {r.name}
                      {r.action}
                    </span>
                  </th>
                  {METRICS.map((m) => (
                    <td key={m.key} className="whitespace-nowrap px-1 py-2 sm:px-2 text-right tabular-nums">
                      {r.cell(m.key)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">{empty}</p>
      )}
    </Panel>
  );
}

function AuditList({ rows }: { rows: AuditRow[] | null }) {
  return (
    <Panel>
      <h3 className="font-semibold">Activity log</h3>
      <p className="text-sm text-muted-foreground">Who opened, changed or exported what. Last 100.</p>
      {rows ? (
        <ol className="mt-3 max-h-96 overflow-y-auto text-sm">
          {rows.map((r) => (
            <li
              key={r.id}
              className="flex flex-col gap-x-3 border-b border-border py-2 last:border-0 sm:flex-row sm:justify-between"
            >
              <span className="min-w-0 break-words">
                <span className="font-medium">
                  {r.actor_name && r.actor_name !== "System" ? r.actor_name : "Automatic"}
                </span>{" "}
                {describe(r)}
              </span>
              <span className="shrink-0 text-muted-foreground">{when(r.created_at)}</span>
            </li>
          ))}
          {rows.length === 0 ? <li className="py-2 text-muted-foreground">Nothing yet.</li> : null}
        </ol>
      ) : (
        <Loading />
      )}
    </Panel>
  );
}

function describe({ action, entity, lead_code, details: d }: AuditRow): string {
  const text = (key: string) => (typeof d?.[key] === "string" ? (d[key] as string) : "");
  const corrected = text("source_before")
    ? `: ${sourceLabel(text("source_before"))} → ${sourceLabel(text("source"))}`
    : "";
  const moved = d?.from_stage && d.from_stage !== d.to_stage ? `, ${d.from_stage} → ${d.to_stage}` : "";
  switch (action) {
    case "view":
      return `opened ${lead_code}`;
    case "list":
      return `looked at the ${text("queue").replace("_", " ")} queue (${d.rows} leads)`;
    case "search": {
      const found = Array.isArray(d?.found) ? d.found : [];
      return `searched by ${text("by")}, found ${found.length ? found.join(", ") : "nobody"}`;
    }
    case "create":
      return `created ${lead_code} from ${sourceLabel(text("source"))}`;
    case "access":
      if (entity === "member") {
        return `changed access of ${text("member")}: ${text("from_role")} → ${text("to_role")}`;
      }
      break;
    case "export":
      return `exported ${d.rows} leads${d.combined ? ", together with all hospitals" : ""}`;
    case "change":
      if (lead_code) return `${text("event") || "changed"} ${lead_code}${corrected}${moved}`;
      break;
  }
  return [text("event") || `${action} ${entity}`, lead_code].filter(Boolean).join(" ");
}
