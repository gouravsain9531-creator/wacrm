"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { ArrowLeft, MessageSquare, Phone } from "lucide-react";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { tracking } from "@/lib/tracking/client";
import {
  DEPARTMENTS, isCallStage, isFinal, isSpoken, LOST_REASONS, OUTCOMES, stagesFor, TAGS,
} from "@/lib/tracking/constants";
import type { OpenLead, TimelineItem } from "@/lib/tracking/types";
import { cn } from "@/lib/utils";
import {
  ErrorNote, errorText, Field, Loading, Panel, Select, StageBadge, SuggestInput, TestBadge,
  TextInput, toLocalInput, when,
} from "./ui";

export function LeadPanel({
  leadId,
  senior,
  onClose,
}: {
  leadId: string;
  /** Owner / admin: may close without a call, and moves the lead on after the visit. */
  senior: boolean;
  onClose: () => void;
}) {
  const [data, setData] = useState<OpenLead | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    tracking<OpenLead>("open-lead", { lead_id: leadId })
      .then((d) => current && setData(d))
      .catch((err) => current && setError(errorText(err)));
    return () => {
      current = false;
    };
  }, [leadId]);

  if (error) {
    return (
      <div className="mx-auto flex max-w-4xl flex-col gap-4">
        <ErrorNote>{error}</ErrorNote>
        <Button variant="outline" className="h-11 self-start" onClick={onClose}>
          <ArrowLeft /> Back to queue
        </Button>
      </div>
    );
  }
  if (!data) return <Loading />;

  const { lead } = data;
  const callable = isCallStage(lead.stage);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      {senior || !callable ? (
        <Button variant="outline" className="h-11 self-start" onClick={onClose}>
          <ArrowLeft /> Back to queue
        </Button>
      ) : (
        <p className="text-sm text-muted-foreground">
          Call the patient, then save the result below. The lead closes when you save.
        </p>
      )}

      <Panel>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-semibold">{lead.patient_name ?? "Name not known"}</h2>
              {lead.is_test ? <TestBadge /> : null}
              <StageBadge stage={lead.stage} />
            </div>
            <p className="mt-1 text-sm text-muted-foreground">{lead.lead_code}</p>
          </div>
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            {lead.patient_mobile ? (
              <a
                href={`tel:${lead.patient_mobile}`}
                className={buttonVariants({ className: "h-11 flex-1 px-4 text-base sm:flex-none" })}
              >
                <Phone /> {lead.patient_mobile}
              </a>
            ) : null}
            {lead.conversation_id ? (
              <Link
                href={`/inbox?c=${lead.conversation_id}`}
                className={buttonVariants({ variant: "outline", className: "h-11 px-4" })}
              >
                <MessageSquare /> WhatsApp chat
              </Link>
            ) : null}
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-4">
          <Fact label="Source" value={lead.source} />
          <Fact label="Department" value={lead.department} />
          <Fact label="Area, city" value={[lead.area, lead.city].filter(Boolean).join(", ")} />
          <Fact label="Age" value={lead.age} />
          <Fact label="Problem" value={lead.problem} wide />
          <Fact label="Relative's mobile" value={lead.attendant_mobile} />
          <Fact label="Caller" value={data.assigned_caller_name} />
          {data.appointment ? (
            <Fact label="Appointment" value={when(data.appointment.scheduled_at)} />
          ) : null}
          {lead.uhid ? <Fact label="UHID" value={lead.uhid} /> : null}
          {lead.lost_reason ? <Fact label="Closed because" value={lead.lost_reason} /> : null}
        </dl>
      </Panel>

      <div className="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
        {callable ? (
          <CallForm data={data} onSaved={onClose} />
        ) : (
          <AfterVisit lead={lead} senior={senior} onSaved={onClose} />
        )}
        <Timeline items={data.timeline} />
      </div>
    </div>
  );
}

function Fact({
  label,
  value,
  wide,
}: {
  label: string;
  value: string | number | null | undefined;
  wide?: boolean;
}) {
  return (
    <div className={cn("min-w-0", wide && "col-span-2")}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words">{value || "–"}</dd>
    </div>
  );
}

function CallForm({ data, onSaved }: { data: OpenLead; onSaved: () => void }) {
  const { lead, appointment } = data;
  const [outcome, setOutcome] = useState("");
  const [stage, setStage] = useState("");
  const [note, setNote] = useState("");
  const [tags, setTags] = useState<string[]>(lead.tags);
  const [nextAt, setNextAt] = useState("");
  const [department, setDepartment] = useState(lead.department ?? "");
  const [area, setArea] = useState(lead.area ?? "");
  const [city, setCity] = useState(lead.city ?? "");
  const [reason, setReason] = useState("");
  const [name, setName] = useState(lead.patient_name ?? "");
  const [age, setAge] = useState(lead.age?.toString() ?? "");
  const [problem, setProblem] = useState(lead.problem ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const spoken = isSpoken(outcome);
  const closing = isFinal(stage);
  const booking = spoken && stage === "Appointment Booked";
  const details = outcome === "Connected" && !closing;

  // Closing the tab is the one way out without saving that we can only warn about.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (outcome || note) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [outcome, note]);

  const pickStage = (next: string) => {
    setStage(next);
    if (next === "Appointment Booked" && appointment && new Date(appointment.scheduled_at) > new Date()) {
      setNextAt(toLocalInput(new Date(appointment.scheduled_at)));
    }
  };
  const pickOutcome = (next: string) => {
    setOutcome(next);
    pickStage(stagesFor(next, lead.stage)[0]);
    setReason(next === "Wrong Number" ? "Wrong number" : "");
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await tracking("save-call", {
        lead_id: lead.id,
        outcome,
        stage,
        note,
        tags,
        next_at: closing || !nextAt ? null : new Date(nextAt).toISOString(),
        department,
        area,
        city,
        reason: closing ? reason : null,
        patient_name: name,
        age,
        problem,
      });
      toast.success(`${lead.lead_code} saved`);
      onSaved();
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  };

  return (
    <Panel>
      <form onSubmit={save} className="flex flex-col gap-4">
        <h3 className="font-semibold">Call result</h3>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1.5 text-sm font-medium">
            What happened<span className="text-red-600 dark:text-red-400"> *</span>
          </legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {OUTCOMES.map((o) => (
              <Choice key={o} on={outcome === o} onClick={() => pickOutcome(o)}>
                {o}
              </Choice>
            ))}
          </div>
        </fieldset>

        {outcome ? (
          <>
            <Field label="What the patient said" required={spoken}>
              <Textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                required={spoken}
                maxLength={4000}
                rows={3}
                className="text-base md:text-sm"
                placeholder={spoken ? "In the patient's own words" : "Optional"}
              />
              <span className="text-xs font-normal text-muted-foreground">
                Notes cannot be edited or deleted after saving.
              </span>
            </Field>

            <Field label="Stage" required>
              <Select value={stage} onChange={(e) => pickStage(e.target.value)} required>
                {stagesFor(outcome, lead.stage).map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </Select>
            </Field>

            {closing ? (
              <Field label="Reason for closing" required>
                <SuggestInput
                  id="lost-reasons"
                  options={LOST_REASONS}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  required
                  maxLength={200}
                />
              </Field>
            ) : (
              <div className="flex flex-col gap-2">
                <Field label={booking ? "Appointment date and time" : "Next call date and time"} required>
                  <TextInput
                    type="datetime-local"
                    value={nextAt}
                    onChange={(e) => setNextAt(e.target.value)}
                    required
                  />
                </Field>
                <div className="flex flex-wrap gap-2">
                  {shortcuts(booking).map((s) => (
                    <Button
                      key={s.label}
                      type="button"
                      variant="outline"
                      className="h-9"
                      onClick={() => setNextAt(toLocalInput(s.at()))}
                    >
                      {s.label}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            <fieldset>
              <legend className="mb-1.5 text-sm font-medium">Tags</legend>
              <div className="flex flex-wrap gap-2">
                {[...new Set([...TAGS, ...lead.tags])].map((tag) => (
                  <Choice
                    key={tag}
                    on={tags.includes(tag)}
                    onClick={() =>
                      setTags((all) => (all.includes(tag) ? all.filter((x) => x !== tag) : [...all, tag]))
                    }
                  >
                    {tag}
                  </Choice>
                ))}
              </div>
            </fieldset>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Department" required={details}>
                <SuggestInput
                  id="departments"
                  options={DEPARTMENTS}
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  required={details}
                  maxLength={200}
                />
              </Field>
              <Field label="Problem">
                <TextInput value={problem} onChange={(e) => setProblem(e.target.value)} maxLength={500} />
              </Field>
              <Field label="Area" required={details}>
                <TextInput value={area} onChange={(e) => setArea(e.target.value)} required={details} maxLength={200} />
              </Field>
              <Field label="City" required={details}>
                <TextInput value={city} onChange={(e) => setCity(e.target.value)} required={details} maxLength={200} />
              </Field>
              <Field label="Patient name">
                <TextInput value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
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
            </div>
          </>
        ) : null}

        {error ? <ErrorNote>{error}</ErrorNote> : null}
        <Button type="submit" className="h-11 text-base" disabled={!outcome || saving}>
          {saving ? "Saving…" : "Save and close lead"}
        </Button>
      </form>
    </Panel>
  );
}

function Choice({ on, onClick, children }: { on: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        "min-h-10 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors",
        on
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-background hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

function shortcuts(booking: boolean): { label: string; at: () => Date }[] {
  const dayAt = (days: number, hour: number) => () => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  const inHours = (hours: number) => () => new Date(Date.now() + hours * 3_600_000);
  return [
    ...(booking ? [] : [{ label: "In 2 hours", at: inHours(2) }]),
    { label: "Tomorrow 10 am", at: dayAt(1, 10) },
    { label: "Tomorrow 5 pm", at: dayAt(1, 17) },
    ...(booking ? [] : [{ label: "In 3 days", at: dayAt(3, 10) }]),
  ];
}

function AfterVisit({
  lead,
  senior,
  onSaved,
}: {
  lead: OpenLead["lead"];
  senior: boolean;
  onSaved: () => void;
}) {
  const [losing, setLosing] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = { Visited: "Treatment Started", "Treatment Started": "Completed" }[lead.stage];

  const move = async (stage: string) => {
    setSaving(true);
    setError(null);
    try {
      await tracking("set-stage", { lead_id: lead.id, stage, reason: reason || null });
      toast.success(`${lead.lead_code}: ${stage}`);
      onSaved();
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  };

  return (
    <Panel className="flex flex-col gap-4">
      <h3 className="font-semibold">{next ? "After the visit" : "Lead closed"}</h3>
      <p className="text-sm text-muted-foreground">
        {lead.arrived_at ? `Arrived ${when(lead.arrived_at)}. ` : ""}
        {senior || !next
          ? null
          : "The hospital has this patient now, so there is nothing more to call about."}
      </p>
      {senior && next ? (
        losing ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void move("Lost");
            }}
          >
            <Field label="Reason for closing" required>
              <SuggestInput
                id="lost-reasons"
                options={LOST_REASONS}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                required
                maxLength={200}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="destructive" className="h-11" disabled={saving}>
                Mark as Lost
              </Button>
              <Button type="button" variant="outline" className="h-11" onClick={() => setLosing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button className="h-11" disabled={saving} onClick={() => void move(next)}>
              Mark {next}
            </Button>
            <Button variant="outline" className="h-11" disabled={saving} onClick={() => setLosing(true)}>
              Lost
            </Button>
          </div>
        )
      ) : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
    </Panel>
  );
}

function Timeline({ items }: { items: TimelineItem[] }) {
  return (
    <Panel>
      <h3 className="font-semibold">History</h3>
      <ol className="mt-3 flex flex-col gap-4">
        {items.map((item) => (
          <li key={item.id} className="border-l-2 border-border pl-3 text-sm">
            {item.type === "note" ? (
              <p className="whitespace-pre-wrap break-words">{item.body}</p>
            ) : (
              <p className="font-medium">{describe(item)}</p>
            )}
            <p className="mt-0.5 text-xs text-muted-foreground">
              {item.by === "System" ? "Automatic" : item.by} · {when(item.at)}
            </p>
          </li>
        ))}
      </ol>
    </Panel>
  );
}

function describe(item: TimelineItem): string {
  const moved =
    item.from_stage && item.from_stage !== item.to_stage
      ? `${item.from_stage} → ${item.to_stage}`
      : null;
  const why = item.reason ? ` (${item.reason})` : "";
  if (item.type === "created") return "Lead created";
  if (item.type === "arrived") return "Arrived at the hospital";
  if (item.type === "call") return `Call: ${item.outcome}${moved ? ` · ${moved}` : ""}${why}`;
  return `${moved ?? item.to_stage}${why}`;
}
