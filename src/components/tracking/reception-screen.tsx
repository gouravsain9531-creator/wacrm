"use client";

import { useState, type FormEvent } from "react";
import { ArrowLeft, CheckCircle2, Search, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { tracking } from "@/lib/tracking/client";
import { DEPARTMENTS, isCallStage, sourceChoices, sourceLabel, SOURCES } from "@/lib/tracking/constants";
import type { ArrivalResult, ReceptionLead, ReceptionResult } from "@/lib/tracking/types";
import { LeadSource } from "./lead-source";
import {
  ErrorNote, errorText, Field, Panel, Select, StageBadge, SuggestInput, TestBadge, TextInput, when,
} from "./ui";

interface WalkInStart {
  name: string;
  mobile: string;
  uhid: string;
}

type View =
  | { name: "search" }
  | { name: "lead"; lead: ReceptionLead }
  | { name: "walk-in"; start: WalkInStart }
  | { name: "saved"; code: string };

export function ReceptionScreen() {
  const [view, setView] = useState<View>({ name: "search" });
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ReceptionResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setResults(null);
    try {
      setResults(await tracking<ReceptionResult[]>("reception-search", { query }));
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  };

  const openLead = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      setView({ name: "lead", lead: await tracking<ReceptionLead>("reception-lead", { lead_id: id }) });
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  };

  const startAgain = () => {
    setView({ name: "search" });
    setQuery("");
    setResults(null);
    setError(null);
  };
  const saved = (code: string) => setView({ name: "saved", code });

  const looksLikeMobile = /^[\d\s+()-]+$/.test(query.trim());
  const newPatient = () =>
    setView({
      name: "walk-in",
      start: {
        name: looksLikeMobile || /\d/.test(query) ? "" : query.trim(),
        mobile: looksLikeMobile ? query.trim() : "",
        uhid: "",
      },
    });

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      {view.name === "search" ? (
        <>
          <form onSubmit={search} className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <Field label="Lead code, mobile or patient name" className="flex-1">
              <TextInput
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="SRK-7K4P9, 98765 43210 or name"
                autoComplete="off"
                autoFocus
                required
              />
            </Field>
            <Button type="submit" className="h-11 px-5 text-base md:h-10" disabled={busy}>
              <Search /> {busy ? "Searching…" : "Search"}
            </Button>
          </form>
          {error ? <ErrorNote>{error}</ErrorNote> : null}
          {results?.map((r) => (
            <button
              key={r.id}
              type="button"
              disabled={busy}
              onClick={() => void openLead(r.id)}
              className="rounded-xl border border-border bg-card p-4 text-left transition-colors hover:bg-muted"
            >
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{r.patient_name ?? "Name not known"}</span>
                {r.is_test ? <TestBadge /> : null}
                <StageBadge stage={r.stage} />
              </span>
              <span className="mt-1 block text-sm text-muted-foreground">
                {[r.lead_code, r.mobile_masked, r.department].filter(Boolean).join(" · ")}
              </span>
            </button>
          ))}
          {results ? (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border p-6 text-center">
              <p className="text-sm text-muted-foreground">
                {results.length ? "Not one of these patients?" : "Nobody matches this search."}
              </p>
              <Button variant={results.length ? "outline" : "default"} className="h-11" onClick={newPatient}>
                <UserPlus /> No lead found: add patient
              </Button>
            </div>
          ) : null}
        </>
      ) : view.name === "saved" ? (
        <Panel className="flex flex-col items-center gap-3 py-10 text-center">
          <CheckCircle2 className="size-10 text-emerald-600 dark:text-emerald-400" />
          <h2 className="text-xl font-semibold">Marked as visited</h2>
          <p className="text-muted-foreground">{view.code}</p>
          <Button className="mt-2 h-11 px-5 text-base" onClick={startAgain}>
            Next patient
          </Button>
        </Panel>
      ) : (
        <>
          <Button
            variant="outline"
            className="h-11 self-start"
            onClick={() => setView({ name: "search" })}
          >
            <ArrowLeft /> Back to search
          </Button>
          {error ? <ErrorNote>{error}</ErrorNote> : null}
          {view.name === "lead" ? (
            <LeadCard
              key={view.lead.id}
              lead={view.lead}
              onSaved={saved}
              onNewVisit={(start) => setView({ name: "walk-in", start })}
            />
          ) : (
            <WalkInForm start={view.start} onSaved={saved} onOpenLead={(id) => void openLead(id)} />
          )}
        </>
      )}
    </div>
  );
}

function LeadCard({
  lead,
  onSaved,
  onNewVisit,
}: {
  lead: ReceptionLead;
  onSaved: (code: string) => void;
  onNewVisit: (start: WalkInStart) => void;
}) {
  const [source, setSource] = useState(lead.source);
  const waiting = isCallStage(lead.stage);
  const closed = ["Completed", "Lost", "Disqualified"].includes(lead.stage);

  return (
    <Panel className="flex flex-col gap-5">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xl font-semibold">{lead.patient_name ?? "Name not known"}</h2>
          {lead.is_test ? <TestBadge /> : null}
          <StageBadge stage={lead.stage} />
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {[lead.lead_code, lead.patient_mobile, lead.age ? `${lead.age} years` : null]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {lead.scheduled_at ? (
          <p className="mt-1 text-sm">Appointment {when(lead.scheduled_at)}</p>
        ) : null}
        <div className="mt-3">
          <LeadSource leadId={lead.id} source={source} onSaved={setSource} />
        </div>
      </div>

      {waiting ? (
        <ArrivalForm lead={{ ...lead, source }} onSaved={onSaved} />
      ) : (
        <div className="flex flex-col gap-3 text-sm">
          <p>
            {lead.arrived_at
              ? `Already marked as visited on ${when(lead.arrived_at)}, UHID ${lead.uhid}.`
              : "This lead was closed before the patient came."}
          </p>
          {closed ? (
            <Button
              className="h-11 self-start"
              onClick={() =>
                onNewVisit({
                  name: lead.patient_name ?? "",
                  mobile: lead.patient_mobile ?? "",
                  uhid: lead.uhid ?? "",
                })
              }
            >
              <UserPlus /> Add a new visit
            </Button>
          ) : null}
        </div>
      )}
    </Panel>
  );
}

function ArrivalForm({ lead, onSaved }: { lead: ReceptionLead; onSaved: (code: string) => void }) {
  // Follows a corrected source until reception picks an answer here.
  const [answer, setAnswer] = useState<string | null>(null);
  const source = answer ?? lead.source;
  const visit = useVisitFields(lead);
  const { submit, saving, error, duplicate } = useArrival(onSaved);

  return (
    <form
      className="flex flex-col gap-4"
      onChange={duplicate.clear}
      onSubmit={(e) => {
        e.preventDefault();
        void submit("arrive", { lead_id: lead.id, source, ...visit.values });
      }}
    >
      <Field label="How did the patient hear about us?" required>
        <Select value={source} onChange={(e) => setAnswer(e.target.value)} required>
          {sourceChoices(lead.source).map((s) => (
            <option key={s} value={s}>
              {sourceLabel(s)}
            </option>
          ))}
        </Select>
      </Field>
      {visit.fields}
      {duplicate.warning}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      <Button type="submit" className="h-12 text-base" disabled={saving}>
        {saving ? "Saving…" : duplicate.warning ? "Same UHID: save anyway" : "Arrived"}
      </Button>
    </form>
  );
}

function WalkInForm({
  start,
  onSaved,
  onOpenLead,
}: {
  start: WalkInStart;
  onSaved: (code: string) => void;
  onOpenLead: (id: string) => void;
}) {
  const [source, setSource] = useState("");
  const [name, setName] = useState(start.name);
  const [mobile, setMobile] = useState(start.mobile);
  const [attendant, setAttendant] = useState("");
  const [age, setAge] = useState("");
  const visit = useVisitFields({ uhid: start.uhid, department: null, doctor_name: null });
  const { submit, saving, error, duplicate, existing } = useArrival(onSaved);

  return (
    <Panel>
      <form
        className="flex flex-col gap-4"
        onChange={duplicate.clear}
        onSubmit={(e) => {
          e.preventDefault();
          void submit("walk-in", { name, mobile, source, attendant_mobile: attendant, age, ...visit.values });
        }}
      >
        <div>
          <h2 className="text-lg font-semibold">New patient at reception</h2>
          <p className="text-sm text-muted-foreground">
            Ask how the patient heard about the hospital. The lead code is made for you.
          </p>
        </div>
        <Field label="Patient name" required>
          <TextInput value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Patient mobile" required>
            <TextInput
              type="tel"
              value={mobile}
              onChange={(e) => setMobile(e.target.value)}
              required
              maxLength={20}
            />
          </Field>
          <Field label="Relative's mobile">
            <TextInput type="tel" value={attendant} onChange={(e) => setAttendant(e.target.value)} maxLength={20} />
          </Field>
        </div>
        <Field label="Source: where did the patient come from?" required>
          <Select value={source} onChange={(e) => setSource(e.target.value)} required>
            <option value="" disabled>
              Choose the source
            </option>
            {SOURCES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </Select>
        </Field>
        <Field label="Age">
          <TextInput
            type="number"
            inputMode="numeric"
            min={0}
            max={120}
            value={age}
            onChange={(e) => setAge(e.target.value)}
          />
        </Field>
        {visit.fields}
        {duplicate.warning}
        {existing ? (
          <ErrorNote>
            <p>
              This mobile already has an open lead: {existing.patient_name ?? "name not known"},{" "}
              {existing.lead_code} ({existing.stage}).
            </p>
            <Button type="button" variant="outline" className="mt-2 h-10" onClick={() => onOpenLead(existing.id)}>
              Open {existing.lead_code}
            </Button>
          </ErrorNote>
        ) : null}
        {error ? <ErrorNote>{error}</ErrorNote> : null}
        <Button type="submit" className="h-12 text-base" disabled={saving}>
          {saving ? "Saving…" : duplicate.warning ? "Same UHID: save anyway" : "Save as arrived"}
        </Button>
      </form>
    </Panel>
  );
}

function useVisitFields(initial: {
  uhid: string | null;
  department: string | null;
  doctor_name: string | null;
}) {
  const [uhid, setUhid] = useState(initial.uhid ?? "");
  const [department, setDepartment] = useState(initial.department ?? "");
  const [doctor, setDoctor] = useState(initial.doctor_name ?? "");
  return {
    values: { uhid, department, doctor },
    fields: (
      <>
        <Field label="UHID" required>
          <TextInput
            value={uhid}
            onChange={(e) => setUhid(e.target.value)}
            required
            maxLength={40}
            autoComplete="off"
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Department">
            <SuggestInput
              id="departments"
              options={DEPARTMENTS}
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              maxLength={200}
            />
          </Field>
          <Field label="Doctor name">
            <TextInput value={doctor} onChange={(e) => setDoctor(e.target.value)} maxLength={200} />
          </Field>
        </div>
      </>
    ),
  };
}

/** Saves an arrival. A UHID already in use needs a second, deliberate press. */
function useArrival(onSaved: (code: string) => void) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ArrivalResult | null>(null);
  const duplicate = result?.duplicate_uhid;

  const submit = async (action: "arrive" | "walk-in", values: Record<string, unknown>) => {
    setSaving(true);
    setError(null);
    try {
      const res = await tracking<ArrivalResult>(action, { ...values, confirm_duplicate: !!duplicate });
      if (res.saved && res.lead_code) return onSaved(res.lead_code);
      setResult(res);
    } catch (err) {
      setError(errorText(err));
    }
    setSaving(false);
  };

  return {
    submit,
    saving,
    error,
    existing: result?.existing_lead ?? null,
    duplicate: {
      // Any edit makes the warning, and the permission it gives, out of date.
      clear: () => setResult(null),
      warning: duplicate ? (
        <div
          role="alert"
          className="rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200"
        >
          This UHID is already used by {duplicate.patient_name ?? "another patient"} (
          {duplicate.lead_code}). Check it. Save only if this is the same person coming again.
        </div>
      ) : null,
    },
  };
}
