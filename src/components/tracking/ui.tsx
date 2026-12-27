"use client";

import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

// Sized for a phone held in one hand: 44 px targets, 16 px text (smaller
// makes iOS zoom into the field).
export const CONTROL =
  "h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 md:h-10 md:text-sm";

export function Select({ className, ...props }: ComponentProps<"select">) {
  return <select className={cn(CONTROL, className)} {...props} />;
}

export function TextInput({ className, ...props }: ComponentProps<"input">) {
  return <input className={cn(CONTROL, className)} {...props} />;
}

export function Field({
  label,
  required,
  children,
  className,
}: {
  label: string;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("flex min-w-0 flex-col gap-1.5 text-sm font-medium", className)}>
      <span>
        {label}
        {required ? <span className="text-red-600 dark:text-red-400"> *</span> : null}
      </span>
      {children}
    </label>
  );
}

/** Free text with suggestions. */
export function SuggestInput({
  id,
  options,
  ...props
}: ComponentProps<"input"> & { id: string; options: readonly string[] }) {
  return (
    <>
      <TextInput list={id} {...props} />
      <datalist id={id}>
        {options.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
    </>
  );
}

export function Panel({ className, ...props }: ComponentProps<"section">) {
  return (
    <section className={cn("rounded-xl border border-border bg-card p-4", className)} {...props} />
  );
}

const STAGE_STYLE: Record<string, string> = {
  New: "border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  Visited: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  "Treatment Started":
    "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  Completed: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  "Appointment Booked": "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
};

export function StageBadge({ stage }: { stage: string }) {
  return (
    <Chip className={STAGE_STYLE[stage] ?? "border-border bg-muted text-foreground"}>{stage}</Chip>
  );
}

export function TestBadge() {
  return (
    <Chip className="border-dashed border-fuchsia-500/60 text-fuchsia-700 dark:text-fuchsia-300">
      TEST
    </Chip>
  );
}

export function Chip({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300"
    >
      {children}
    </div>
  );
}

export function Loading() {
  return (
    <div className="flex justify-center py-12" role="status" aria-label="Loading">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
    </div>
  );
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "–";
  return new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "Something went wrong. Try again.";
}

/** A Date as the value of a datetime-local input, in the device's own time. */
export function toLocalInput(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}
