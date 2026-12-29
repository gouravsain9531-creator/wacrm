// ============================================================
// Account role helpers — pure, unit-testable, no I/O.
//
// Mirrors the `account_role_enum` Postgres type from migration
// 017_account_sharing.sql. The hierarchy is intentionally a flat
// ordinal (owner=4 … reception=0) — it matches the same CASE
// expression the `is_account_member(account_id, min_role)` SQL
// helper uses, so server-side TypeScript guards and database-side
// RLS speak the same language.
//
// Predicates (`canManageMembers`, `canEditSettings`, …) are the
// single source of truth for "what can this role do?" — both
// API route guards and UI gates should call them rather than
// open-coding their own role checks. That keeps role-policy
// changes a one-file diff.
// ============================================================

//
// `caller` and `reception` come from migration 075. `agent` is the
// original name for what is now a caller; existing rows keep working.
export type AccountRole =
  | "owner"
  | "admin"
  | "agent"
  | "caller"
  | "viewer"
  | "reception";

/** Ordered list of every valid role, lowest privilege first. */
export const ACCOUNT_ROLES: readonly AccountRole[] = [
  "reception",
  "viewer",
  "agent",
  "caller",
  "admin",
  "owner",
] as const;

/**
 * Numeric rank of a role. Higher = more privileged. Mirrors the
 * CASE expression in `is_account_member` so JS/SQL stay aligned.
 */
export function roleRank(role: AccountRole): number {
  switch (role) {
    case "owner":
      return 4;
    case "admin":
      return 3;
    case "agent":
    case "caller":
      return 2;
    case "viewer":
      return 1;
    // Below viewer on purpose: the front desk works only through the
    // reception screen and has no access to the inbox or contacts.
    case "reception":
      return 0;
  }
}

/**
 * True iff `role` is at least as privileged as `min`. Use this
 * for any "user has at least admin" / "at least agent" checks.
 */
export function hasMinRole(role: AccountRole, min: AccountRole): boolean {
  return roleRank(role) >= roleRank(min);
}

/** Type-narrow an unknown string into a valid `AccountRole`. */
export function isAccountRole(value: unknown): value is AccountRole {
  return (
    typeof value === "string" &&
    (ACCOUNT_ROLES as readonly string[]).includes(value)
  );
}

// ============================================================
// Capability predicates
//
// Every UI gate and API route guard should call one of these
// instead of comparing role strings inline. Adding a capability
// = one new predicate here + one call site change per consumer.
// ============================================================

/** Owner / admin: invite, remove, change roles. */
export function canManageMembers(role: AccountRole): boolean {
  return hasMinRole(role, "admin");
}

/**
 * Owner / admin: edit account-wide settings (WhatsApp config,
 * message templates, pipelines, tags, custom fields, account
 * name). Excludes per-user settings like avatar or own password.
 */
export function canEditSettings(role: AccountRole): boolean {
  return hasMinRole(role, "admin");
}

/**
 * Owner / admin / agent: write operational data — send messages,
 * create contacts, move deals, run broadcasts, edit automations.
 * Viewers are read-only.
 */
export function canSendMessages(role: AccountRole): boolean {
  return hasMinRole(role, "agent");
}

/**
 * Viewer: read-only across everything. Provided as a positive
 * predicate so UI gates read naturally (`if (canViewOnly(role))`
 * shows the "Read-only" tooltip without inverting `canSendMessages`).
 */
export function canViewOnly(role: AccountRole): boolean {
  return role === "viewer";
}

/** Owner only: irreversible destructive operations. */
export function canDeleteAccount(role: AccountRole): boolean {
  return role === "owner";
}

/** Owner only: hand the account to another member. */
export function canTransferOwnership(role: AccountRole): boolean {
  return role === "owner";
}

/** Owner / admin: bulk messaging. Calling staff write to one patient at a time. */
export function canSendBroadcasts(role: AccountRole): boolean {
  return hasMinRole(role, "admin");
}

/** Owner / admin: delete records. Staff never delete. */
export function canDeleteRecords(role: AccountRole): boolean {
  return hasMinRole(role, "admin");
}

/** Owner only: save patient photos and files to a device. */
export function canDownloadMedia(role: AccountRole): boolean {
  return role === "owner";
}

/** Owner only: export data. */
export function canExportData(role: AccountRole): boolean {
  return role === "owner";
}

// Hospital tracking. These roles are not a ladder (a caller must not
// mark a visit, reception must not log a call), so each screen lists who
// may use it. The database functions in migrations 077, 080 and 083 enforce the same
// lists; keep them in step.
export const TRACKING_ROLES = {
  calls: ["owner", "admin", "caller", "agent"],
  reception: ["owner", "admin", "reception"],
  leadSource: ["owner", "admin", "caller", "agent", "reception"],
  dashboard: ["owner", "admin", "viewer"],
  postVisit: ["owner", "admin"],
  audit: ["owner", "admin"],
  reports: ["owner", "admin"],
  export: ["owner"],
  setup: ["owner"],
} as const satisfies Record<string, readonly AccountRole[]>;

export type TrackingArea = keyof typeof TRACKING_ROLES;

export function canUseTracking(role: AccountRole, area: TrackingArea): boolean {
  return (TRACKING_ROLES[area] as readonly AccountRole[]).includes(role);
}

/** Where a role lands after signing in, and where it is sent back to. */
export function homePath(role: AccountRole): string {
  if (role === "reception") return "/reception";
  if (role === "caller" || role === "agent") return "/calls";
  return "/dashboard";
}

const CALLER_PATHS = ["/calls", "/inbox", "/notifications"];
const STAFF_PATHS: Partial<Record<AccountRole, readonly string[]>> = {
  reception: ["/reception", "/notifications"],
  caller: CALLER_PATHS,
  agent: CALLER_PATHS,
};

/** Whether a role has any use for a page. Access itself is enforced by RLS. */
export function canOpenPath(role: AccountRole, pathname: string): boolean {
  const within = (path: string) =>
    pathname === path || pathname.startsWith(`${path}/`);
  if (within("/calls")) return canUseTracking(role, "calls");
  if (within("/reception")) return canUseTracking(role, "reception");
  if (within("/tracking")) return canUseTracking(role, "dashboard");
  return STAFF_PATHS[role]?.some(within) ?? true;
}
