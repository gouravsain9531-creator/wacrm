"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import { tracking } from "@/lib/tracking/client";
import { cn } from "@/lib/utils";
import { ErrorNote, errorText, Loading } from "./ui";
import { useTracking } from "./use-tracking";

interface Status {
  can_connect: boolean;
  page_id: string | null;
  name?: string;
  leads_on?: boolean;
  problem?: string;
}
interface Choice {
  id: string;
  name: string;
  usable: boolean;
}

/** What the login at Meta came back with, in the address of this page. */
export const facebookResult = () =>
  typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("facebook");

const RESULTS: Record<string, string> = {
  cancelled: "Facebook was closed before the Page was connected. Nothing has changed.",
  expired: "The Facebook login took too long or was started elsewhere. Connect again.",
  failed: "Facebook did not accept the login. Try again.",
};

export function FacebookPage({ reload: reloadSetup }: { reload: () => void }) {
  const { data, error, reload } = useTracking<Status>("facebook-page", { do: "status" });
  const [result, setResult] = useState(facebookResult);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // Back from Facebook, the page starts at the top: go to where the owner left.
  const loaded = Boolean(data);
  useEffect(() => {
    if (result && loaded) document.getElementById("lead-forms")?.scrollIntoView();
  }, [result, loaded]);

  const finish = () => {
    window.history.replaceState(null, "", window.location.pathname);
    setResult(null);
    reload();
    reloadSetup();
  };
  const disconnect = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const { told_meta } = await tracking<{ told_meta: boolean }>("facebook-page", { do: "disconnect" });
      if (told_meta) toast.success("Page disconnected");
      else toast.warning("Page disconnected here, but Meta could not be told. Remove the app in the Page's settings too.");
      finish();
    } catch (err) {
      setProblem(errorText(err));
    }
    setAsking(false);
    setBusy(false);
  };

  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <Loading />;
  if (result === "choose") return <ChoosePage finish={finish} />;

  return (
    <div className="mt-3 flex flex-col gap-3 text-sm">
      {result && RESULTS[result] ? <ErrorNote>{RESULTS[result]}</ErrorNote> : null}
      {data.page_id ? (
        <div className="rounded-lg border border-border p-3">
          <p className="break-words font-medium">{data.name ?? `Page ${data.page_id}`}</p>
          {data.problem ? null : (
            <p className="text-muted-foreground">
              {data.leads_on
                ? "Connected. Meta is set to send new leads from this Page's forms."
                : "Meta does not send new leads from this Page yet. Connect it again."}
            </p>
          )}
        </div>
      ) : (
        <p className="text-muted-foreground">
          No Page is connected. Sign in at Facebook and choose the Page that runs the lead forms.
        </p>
      )}
      {data.problem ? <ErrorNote>{data.problem}</ErrorNote> : null}
      {problem ? <ErrorNote>{problem}</ErrorNote> : null}
      {asking ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>New leads from this Page will stop coming in.</span>
          <Button variant="destructive" className="h-10" disabled={busy} onClick={() => void disconnect()}>
            {busy ? "Disconnecting…" : "Disconnect it"}
          </Button>
          <Button variant="outline" className="h-10" disabled={busy} onClick={() => setAsking(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {data.can_connect ? (
            // A plain link: the browser has to leave for Facebook and come back.
            <a href="/api/meta/page-login" className={cn(buttonVariants(), "h-11 px-6")}>
              {data.page_id ? "Connect again or change Page" : "Connect Facebook Page"}
            </a>
          ) : (
            <p className="text-muted-foreground">
              To connect with a button, META_APP_ID and META_APP_SECRET must be set on the server.
            </p>
          )}
          {data.page_id ? (
            <Button variant="outline" className="h-11" onClick={() => setAsking(true)}>
              Disconnect
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

function ChoosePage({ finish }: { finish: () => void }) {
  const { data, error } = useTracking<{ pages: Choice[] }>("facebook-page", { do: "choices" });
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const connect = async (page: Choice) => {
    setBusy(page.id);
    setProblem(null);
    try {
      const { name } = await tracking<{ name: string }>("facebook-page", { do: "connect", page_id: page.id });
      toast.success(`${name} is connected`);
      finish();
    } catch (err) {
      setProblem(errorText(err));
      setBusy(null);
    }
  };

  return (
    <div className="mt-3 flex flex-col gap-3 text-sm">
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {!data && !error ? <Loading /> : null}
      {data?.pages.length ? (
        <>
          <p className="font-medium">Choose the Page that runs this hospital&apos;s lead forms</p>
          <ul className="flex flex-col gap-2">
            {data.pages.map((page) => (
              <li
                key={page.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
              >
                <div className="min-w-0">
                  <p className="break-words font-medium">{page.name}</p>
                  <p className="text-muted-foreground">
                    {page.usable ? `Page ID ${page.id}` : "You need ad access to this Page"}
                  </p>
                </div>
                <Button
                  className="h-10"
                  aria-label={`Connect ${page.name}`}
                  disabled={!page.usable || busy !== null}
                  onClick={() => void connect(page)}
                >
                  {busy === page.id ? "Connecting…" : "Connect"}
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {data && !data.pages.length ? (
        <ErrorNote>
          Facebook showed no Page. Connect again and tick the Page in Facebook&apos;s window. You need access to it.
        </ErrorNote>
      ) : null}
      {problem ? <ErrorNote>{problem}</ErrorNote> : null}
      <Button variant="outline" className="h-10 self-start" disabled={busy !== null} onClick={finish}>
        Back
      </Button>
    </div>
  );
}
