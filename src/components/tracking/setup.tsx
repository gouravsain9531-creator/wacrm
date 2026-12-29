"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { tracking } from "@/lib/tracking/client";
import { LINK_SOURCES, SHARED_LINKS, sourceLabel } from "@/lib/tracking/constants";
import type { Setup as SetupData } from "@/lib/tracking/types";
import { FacebookPage } from "./facebook-page";
import { ErrorNote, errorText, Field, Loading, Panel, Select, TextInput, when } from "./ui";
import { useTracking } from "./use-tracking";

type Secret = "intake_key" | "leadgen_verify_token";

export function Setup() {
  const { data, error, reload } = useTracking<SetupData>("setup");
  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <Loading />;
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm text-muted-foreground">
        Only you, the owner, can see and change this page. Saved tokens are never shown again.
      </p>
      <MetaPanel setup={data} reload={reload} />
      <FormsPanel setup={data} reload={reload} />
      <WebsitePanel setup={data} reload={reload} />
      <SharePanel setup={data} reload={reload} />
      <LinksPanel setup={data} reload={reload} />
      <HoursPanel setup={data} reload={reload} />
    </div>
  );
}

interface PanelProps {
  setup: SetupData;
  reload: () => void;
}

/** One panel's form: posts its named fields, then loads the page's data again. */
function SetupForm({
  children,
  reload,
  label = "Save",
}: {
  children: ReactNode;
  reload: () => void;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true);
    setError(null);
    try {
      await tracking("save-setup", Object.fromEntries(new FormData(form)));
      form.querySelectorAll<HTMLInputElement>("input[type=password]").forEach((i) => (i.value = ""));
      toast.success("Saved");
      reload();
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  };
  return (
    <form onSubmit={save} className="mt-3 flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">{children}</div>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      <Button type="submit" className="h-11 self-start px-6" disabled={busy}>
        {busy ? "Saving…" : label}
      </Button>
    </form>
  );
}

function SecretField({ label, name, saved }: { label: string; name: string; saved: boolean }) {
  return (
    <Field label={label}>
      <TextInput
        type="password"
        name={name}
        autoComplete="off"
        maxLength={1000}
        placeholder={saved ? "Saved. Leave empty to keep it" : "Paste it here"}
      />
    </Field>
  );
}

function MetaPanel({ setup, reload }: PanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sendTest = async () => {
    setBusy(true);
    setError(null);
    try {
      await tracking("test-meta");
      toast.success("Meta accepted the test event. Look for it in Events Manager, under Test events.");
      reload();
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  };

  return (
    <Panel>
      <h3 className="font-semibold">Send outcomes to Meta</h3>
      <SetupForm reload={reload}>
        <Field label="Dataset (pixel) ID">
          <TextInput name="dataset_id" inputMode="numeric" defaultValue={setup.dataset_id ?? ""} />
        </Field>
        <SecretField label="Access token" name="access_token" saved={setup.has_access_token} />
        <Field label="WhatsApp dataset ID, if it is a different one">
          <TextInput name="wa_dataset_id" inputMode="numeric" defaultValue={setup.wa_dataset_id ?? ""} />
        </Field>
        <Field label="Test event code">
          <TextInput
            name="test_event_code"
            defaultValue={setup.test_event_code ?? ""}
            placeholder="Events Manager → Test events"
          />
        </Field>
        <Field label="Sending">
          {/* The database may switch this off when a token changes. */}
          <Select key={setup.mode} name="mode" defaultValue={setup.mode}>
            <option value="off">Off</option>
            <option value="test">Test: TEST leads only, with the test code</option>
            <option value="live" disabled={setup.is_test || !setup.tested_at}>
              Live: real leads only
            </option>
          </Select>
        </Field>
      </SetupForm>
      <div className="mt-4 flex flex-col gap-2 border-t border-border pt-4 text-sm">
        <Button variant="outline" className="h-11 self-start" disabled={busy} onClick={() => void sendTest()}>
          {busy ? "Sending…" : "Send a test event"}
        </Button>
        {error ? <ErrorNote>{error}</ErrorNote> : null}
        <p className="text-muted-foreground">
          {setup.tested_at
            ? `Meta last accepted a test event on ${when(setup.tested_at)}.`
            : "Live can be chosen after Meta has accepted a test event."}{" "}
          {setup.is_test ? "This is a test hospital, so it can only use test mode. " : ""}
          Meta also counts test events, so use a dataset that no running campaign depends on.
        </p>
      </div>
    </Panel>
  );
}

function FormsPanel({ setup, reload }: PanelProps) {
  const [byHand, setByHand] = useState(0);
  return (
    <Panel id="lead-forms" className="scroll-mt-4">
      <h3 className="font-semibold">Meta lead forms</h3>
      {/* The key asks Meta again after a token was entered by hand. */}
      <FacebookPage key={byHand} reload={reload} />
      <details className="mt-4 border-t border-border pt-4">
        <summary className="cursor-pointer text-sm">Enter a Page token by hand instead</summary>
        <SetupForm
          reload={() => {
            setByHand((n) => n + 1);
            reload();
          }}
        >
          <Field label="Facebook Page ID">
            <TextInput
              key={setup.page_id}
              name="page_id"
              inputMode="numeric"
              defaultValue={setup.page_id ?? ""}
            />
          </Field>
          <SecretField label="Page access token" name="page_token" saved={setup.has_page_token} />
        </SetupForm>
      </details>
      <div className="mt-4 border-t border-border pt-4 text-sm">
        <p>Webhook address for the Page (field: leadgen)</p>
        <CopyLine text={`${window.location.origin}/api/meta/leadgen`} />
        <NewSecret
          what="leadgen_verify_token"
          name="verify token"
          exists={setup.has_leadgen_verify_token}
          reload={reload}
        />
      </div>
    </Panel>
  );
}

function WebsitePanel({ setup, reload }: PanelProps) {
  return (
    <Panel>
      <h3 className="font-semibold">Hospital website form</h3>
      <SetupForm reload={reload}>
        <Field label="Hospital WhatsApp number, with country code">
          <TextInput
            name="whatsapp_number"
            inputMode="numeric"
            defaultValue={setup.whatsapp_number ?? ""}
            placeholder="91XXXXXXXXXX"
          />
        </Field>
        <Field label="Page with the enquiry form">
          <TextInput
            name="form_url"
            type="url"
            defaultValue={setup.form_url ?? ""}
            placeholder="https://hospital.com/enquiry"
            maxLength={300}
          />
        </Field>
      </SetupForm>
      <div className="mt-4 border-t border-border pt-4 text-sm">
        <p>The website&apos;s server sends each form to this address</p>
        <CopyLine text={`${window.location.origin}/api/intake/website`} />
        <NewSecret what="intake_key" name="website key" exists={setup.has_intake_key} reload={reload} />
        <p className="mt-2 text-muted-foreground">
          The key belongs on the website&apos;s server, never inside the web page.
        </p>
      </div>
    </Panel>
  );
}

/** The usual places a hospital shares, each with its own ready link. */
function SharePanel({ setup, reload }: PanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const makeWhatsApp = async (link: (typeof SHARED_LINKS)[number]) => {
    setBusy(true);
    setError(null);
    try {
      await tracking("add-link", { label: link.name, source: link.source });
      reload();
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  };
  return (
    <Panel>
      <h3 className="font-semibold">Links to share</h3>
      <p className="text-sm text-muted-foreground">
        Use each link only in its own place. The patient fills in the form, then WhatsApp opens with the
        lead code, and the source is saved by itself.
      </p>
      {setup.form_url ? null : (
        <p className="mt-3 text-sm font-medium">
          Save the page with the enquiry form above to get these links.
        </p>
      )}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      <ul className="mt-3 border-t border-border">
        {SHARED_LINKS.map((link) => {
          const direct = setup.links.find((l) => l.label === link.name && l.source === link.source);
          return (
            <li key={link.name} className="border-b border-border py-3 text-sm last:border-0">
              <span className="font-medium">{link.name}</span>{" "}
              <span className="text-muted-foreground">Saved as {link.source}</span>
              {setup.form_url ? <CopyLine text={`${setup.form_url}?${link.marks}`} /> : null}
              {link.source === "Website" ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  For SMS, email or print. Inside the website use the plain address: this link would replace
                  the source of a visitor who came from Instagram or Google.
                </p>
              ) : null}
              {direct ? (
                <div className="mt-2">
                  <p className="text-xs text-muted-foreground">Straight to WhatsApp, without the form</p>
                  <WhatsAppLine number={setup.whatsapp_number} code={direct.code} />
                </div>
              ) : (
                <Button
                  variant="outline"
                  className="mt-2 h-10"
                  disabled={busy}
                  onClick={() => void makeWhatsApp(link)}
                >
                  Make a direct WhatsApp link
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">
        With a direct WhatsApp link the source sits in the message text. A patient who deletes that text
        is saved as WhatsApp.
      </p>
    </Panel>
  );
}

function LinksPanel({ setup, reload }: PanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true);
    setError(null);
    try {
      await tracking("add-link", Object.fromEntries(new FormData(form)));
      form.reset();
      reload();
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  };
  // Those of "Links to share" are shown there.
  const links = setup.links.filter(
    (l) => !SHARED_LINKS.some((s) => s.name === l.label && s.source === l.source),
  );
  return (
    <Panel>
      <h3 className="font-semibold">More WhatsApp links</h3>
      <p className="text-sm text-muted-foreground">
        For a poster, a doctor who refers patients, or one campaign. The code in the message tells where
        the patient came from.
      </p>
      <form onSubmit={add} className="mt-3 flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Name" required>
            <TextInput name="label" required maxLength={80} placeholder="Poster at the gate" />
          </Field>
          <Field label="Source" required>
            <Select name="source" required>
              {LINK_SOURCES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Select>
          </Field>
          <Field label="Campaign">
            <TextInput name="campaign" maxLength={200} />
          </Field>
        </div>
        {error ? <ErrorNote>{error}</ErrorNote> : null}
        <Button type="submit" className="h-11 self-start px-6" disabled={busy}>
          Make link
        </Button>
      </form>
      {links.length ? (
        <ul className="mt-4 border-t border-border">
          {links.map((l) => (
            <li key={l.code} className="border-b border-border py-3 text-sm last:border-0">
              <span className="font-medium">{l.label}</span>{" "}
              <span className="text-muted-foreground">
                {[sourceLabel(l.source), l.campaign].filter(Boolean).join(" · ")}
              </span>
              <WhatsAppLine number={setup.whatsapp_number} code={l.code} />
            </li>
          ))}
        </ul>
      ) : null}
      {links.length && !setup.whatsapp_number ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Save the hospital WhatsApp number above to get full links.
        </p>
      ) : null}
    </Panel>
  );
}

function HoursPanel({ setup, reload }: PanelProps) {
  return (
    <Panel>
      <h3 className="font-semibold">Working hours for calls</h3>
      <p className="text-sm text-muted-foreground">
        The 15 minutes to call a new lead run only in these hours.
      </p>
      <SetupForm reload={reload}>
        <Field label="From" required>
          <TextInput type="time" name="work_start" required defaultValue={setup.work_start} />
        </Field>
        <Field label="To" required>
          <TextInput type="time" name="work_end" required defaultValue={setup.work_end} />
        </Field>
      </SetupForm>
    </Panel>
  );
}

function NewSecret({
  what,
  name,
  exists,
  reload,
}: {
  what: Secret;
  name: string;
  exists: boolean;
  reload: () => void;
}) {
  const [secret, setSecret] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setAsking(false);
    setError(null);
    try {
      const made = await tracking<{ secret: string }>("save-setup", { create: what });
      setSecret(made.secret);
      reload();
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div className="mt-3">
      {secret ? (
        <>
          <p className="font-medium">Copy the {name} now. It is shown only this once.</p>
          <CopyLine text={secret} />
        </>
      ) : asking ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>The old {name} stops working at once.</span>
          <Button variant="destructive" className="h-10" onClick={() => void create()}>
            Replace it
          </Button>
          <Button variant="outline" className="h-10" onClick={() => setAsking(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          variant="outline"
          className="h-10"
          onClick={() => (exists ? setAsking(true) : void create())}
        >
          {exists ? `Replace the ${name}` : `Create a ${name}`}
        </Button>
      )}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
    </div>
  );
}

function WhatsAppLine({ number, code }: { number: string | null; code: string }) {
  const text = `Hello! Ref: ${code}`;
  return <CopyLine text={number ? `https://wa.me/${number}?text=${encodeURIComponent(text)}` : text} />;
}

function CopyLine({ text }: { text: string }) {
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => toast.success("Copied"),
      () => toast.error("Could not copy. Select the text instead."),
    );
  return (
    <div className="mt-1 flex items-center gap-2">
      <code className="min-w-0 flex-1 break-all rounded-lg bg-muted px-3 py-2 text-xs">{text}</code>
      <Button variant="outline" size="icon" className="size-10" aria-label="Copy" onClick={() => void copy()}>
        <Copy />
      </Button>
    </div>
  );
}
