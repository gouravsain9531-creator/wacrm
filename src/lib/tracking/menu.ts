import { canOpenPath, type AccountRole } from "@/lib/auth/roles";

const TRACKING_PAGES = ["/tracking", "/calls", "/reception"];

/** Remembered while switching: the next account is a hospital, whichever it is. */
export const ANY_HOSPITAL = "any";

/** What the last visit in this browser knew. Only steers the menu. */
export interface RememberedMenu {
  accountId: string;
  role: AccountRole;
}

export interface MenuState {
  /** Null until the profile has loaded. */
  accountId: string | null;
  role: AccountRole | null;
  /** Whether the account is a hospital; null while unknown or after a failed request. */
  isHospital: boolean | null;
  remembered: RememberedMenu | null;
}

/** Whether the hospital screens belong to this account, by the best answer so far. */
export function isTracked({ accountId, role, isHospital, remembered }: MenuState): boolean {
  // Reception never had any plain CRM pages to begin with.
  if (role === "reception") return true;
  if (isHospital !== null) return isHospital;
  if (!remembered) return false;
  return !accountId || [accountId, ANY_HOSPITAL].includes(remembered.accountId);
}

/**
 * Whether the menu offers a page. While a refresh is still loading, the
 * last visit answers, so items neither flash up nor vanish.
 */
export function canOpenPage(state: MenuState, pathname: string): boolean {
  const tracked = isTracked(state);
  const isTracking = TRACKING_PAGES.some(
    (page) => pathname === page || pathname.startsWith(`${page}/`),
  );
  const role = state.role ?? state.remembered?.role;
  if (!role) return !isTracking;
  if (isTracking) return tracked && canOpenPath(role, pathname);
  // A plain account keeps the whole CRM. Until that is certain, hold
  // staff back rather than flash a CRM page.
  if (state.isHospital === false && !tracked) return true;
  return canOpenPath(role, pathname);
}

const KEY = "wacrm:hospital-menu";

export function parseRemembered(raw: string | null): RememberedMenu | null {
  const [accountId, role] = raw?.split(" ") ?? [];
  return accountId && role ? { accountId, role: role as AccountRole } : null;
}

/** The stored text, or null where storage is empty or blocked. */
export function readRemembered(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function remember(menu: RememberedMenu | null): void {
  try {
    if (menu) localStorage.setItem(KEY, `${menu.accountId} ${menu.role}`);
    else localStorage.removeItem(KEY);
  } catch {
    // Storage is blocked: the menu then waits for the server.
  }
}
