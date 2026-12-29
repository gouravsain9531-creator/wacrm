"use client";

import { useState, type ReactNode } from "react";
import { sourceLabel, withEverySource } from "@/lib/tracking/constants";
import type { FirstCall, Report, ReportGroup } from "@/lib/tracking/types";
import { ErrorNote, Loading, Panel, Select, TestBadge, when } from "./ui";
import { useTracking } from "./use-tracking";

const PERIODS = [
  { days: 7, label: "Last 7 days" },
  { days: 30, label: "Last 30 days" },
  { days: 0, label: "All time" },
];

const COLUMNS: { key: keyof ReportGroup; label: string }[] = [
  { key: "leads", label: "Leads" },
  { key: "contacted", label: "Contacted" },
  { key: "qualified", label: "Qualified" },
  { key: "booked", label: "Booked" },
  { key: "visited", label: "Visited" },
  { key: "treatment", label: "Treatment" },
];

const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "–");

export function Reports() {
  const [days, setDays] = useState(30);
  const { data, error } = useTracking<Report>("report", { days: days || null });

  return (
    <div className="flex flex-col gap-6">
      <Select
        aria-label="Period"
        className="self-start sm:w-48"
        value={days}
        onChange={(e) => setDays(Number(e.target.value))}
      >
        {PERIODS.map((p) => (
          <option key={p.days} value={p.days}>
            {p.label}
          </option>
        ))}
      </Select>
      {error ? <ErrorNote>{error}</ErrorNote> : data ? <ReportBody report={data} /> : <Loading />}
    </div>
  );
}

function ReportBody({ report }: { report: Report }) {
  const { response } = report;
  const sources = withEverySource<ReportGroup>(
    report.groups.filter((g) => g.kind === "source"),
    (g) => g.name,
    (name) => ({
      kind: "source", name, leads: 0, contacted: 0, qualified: 0, booked: 0, visited: 0, treatment: 0, junk: 0,
    }),
  ).map((g) => ({ ...g, name: sourceLabel(g.name) }));
  return (
    <>
      <GroupTable title="By source" groups={sources} />
      <GroupTable title="By campaign" groups={report.groups.filter((g) => g.kind === "campaign")} />
      <GroupTable title="By department" groups={report.groups.filter((g) => g.kind === "department")} />

      <Panel>
        <h3 className="font-semibold">Response time</h3>
        <p className="text-sm text-muted-foreground">
          A lead is late when nobody called within 15 minutes of working hours ({report.work}).
        </p>
        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Figure label="Leads to call" value={response.leads} />
          <Figure label="Called" value={response.called} />
          <Figure
            label="Usual wait"
            value={response.median_minutes === null ? "–" : duration(response.median_minutes)}
          />
          <Figure label="Late" value={`${response.late} (${percent(response.late, response.leads)})`} />
        </dl>
        <CallList title="Late leads" empty="No late leads." rows={report.late} />
        <CallList title="First call per lead" empty="No calls yet." rows={report.calls} />
      </Panel>

      <Panel className="p-0">
        <Heading title="Daily check" note="Last 7 days. Anything but 0 in the last three columns needs a look." />
        <Table
          head={["Day", "Leads", "Source unknown", "Arrived", "Visited", "UHID pending", "Mismatch", "Did not come"]}
          rows={report.daily.map((d) => [
            new Date(`${d.day}T00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" }),
            d.leads,
            percent(d.unknown, d.leads),
            d.arrived,
            d.visited,
            d.uhid_pending,
            d.mismatch,
            d.missed,
          ])}
        />
        <p className="px-4 pb-4 text-xs text-muted-foreground">
          Mismatch: arrived at reception but not marked visited, or the other way round. Did not come:
          appointment time passed, still not arrived.
        </p>
      </Panel>
    </>
  );
}

function GroupTable({ title, groups }: { title: string; groups: ReportGroup[] }) {
  return (
    <Panel className="p-0">
      <Heading title={title} note="Junk: spam, wrong number or duplicate" />
      {groups.length ? (
        <Table
          head={[title.replace("By ", "").replace(/^./, (c) => c.toUpperCase()), ...COLUMNS.map((c) => c.label), "Junk"]}
          rows={groups.map((g) => [g.name, ...COLUMNS.map((c) => g[c.key]), percent(g.junk, g.leads)])}
        />
      ) : (
        <p className="p-4 text-sm text-muted-foreground">No leads in this period.</p>
      )}
    </Panel>
  );
}

export function Heading({ title, note }: { title: string; note?: string }) {
  return (
    <div className="px-4 pt-4">
      <h3 className="font-semibold">{title}</h3>
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}

/** First column is the name of the row, the others are numbers. */
export function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto p-3 sm:p-4" tabIndex={0} role="region" aria-label={`${head[0]} table`}>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            {head.map((label, i) => (
              <th
                key={label}
                scope="col"
                className={i ? "px-2 py-2 text-right font-medium" : "py-2 pr-3 text-left font-medium"}
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, r) => (
            <tr key={r} className="border-b border-border last:border-0">
              {cells.map((cell, i) =>
                i ? (
                  <td key={i} className="whitespace-nowrap px-2 py-2 text-right tabular-nums">
                    {cell}
                  </td>
                ) : (
                  <th key={i} scope="row" className="min-w-28 break-words py-2 pr-3 text-left font-medium">
                    {cell}
                  </th>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Figure({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function CallList({ title, empty, rows }: { title: string; empty: string; rows: FirstCall[] }) {
  return (
    <details className="mt-3 border-t border-border pt-3" open={title === "Late leads" && rows.length > 0}>
      <summary className="min-h-8 cursor-pointer text-sm font-medium">
        {title} ({rows.length === 100 ? "last 100" : rows.length})
      </summary>
      {rows.length ? (
        <ul className="mt-2 max-h-80 overflow-y-auto text-sm">
          {rows.map((r) => (
            <li
              key={r.lead_code}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border py-2 last:border-0"
            >
              <span className="flex items-center gap-2">
                <span className="font-medium">{r.lead_code}</span>
                {r.is_test ? <TestBadge /> : null}
                <span className="text-muted-foreground">{sourceLabel(r.source)}</span>
              </span>
              <span className="text-muted-foreground">
                In {when(r.created_at)} ·{" "}
                {r.called_at ? (
                  `called after ${duration(r.minutes ?? 0)}`
                ) : (
                  <span className="font-medium text-red-700 dark:text-red-300">not called yet</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">{empty}</p>
      )}
    </details>
  );
}

function duration(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ${Math.round(minutes % 60)} min`;
  return `${Math.floor(minutes / 1440)} d ${Math.round((minutes % 1440) / 60)} h`;
}
