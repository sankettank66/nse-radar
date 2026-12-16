// IST (Asia/Kolkata, UTC+5:30, no DST) helpers — safe for client and server.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function toIST(date: Date): Date {
  return new Date(date.getTime() + IST_OFFSET_MS);
}

export function istMinutesOfDay(date: Date): number {
  const ist = toIST(date);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

/** "HH:MM" in IST */
export function formatISTTimeSlot(date: Date): string {
  const ist = toIST(date);
  return `${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")}`;
}

/** "HH:MM:SS" in IST */
export function formatISTTime(date: Date): string {
  const ist = toIST(date);
  return `${formatISTTimeSlot(date)}:${String(ist.getUTCSeconds()).padStart(2, "0")}`;
}

/** "YYYYMMDD" of the IST calendar day (not UTC — the old formatDate bug). */
export function istDateKey(date: Date): string {
  const ist = toIST(date);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

/** Floor a timestamp to a slot boundary (default 5 min), seconds/ms zeroed. */
export function floorToSlot(date: Date, slotMinutes = 5): Date {
  const flooredMs = Math.floor(date.getTime() / (slotMinutes * 60_000)) * slotMinutes * 60_000;
  return new Date(flooredMs);
}

/** Mon–Fri and 09:15–15:30 IST. Does not know about NSE holidays. */
export function isMarketHoursIST(date: Date): boolean {
  const day = toIST(date).getUTCDay();
  if (day === 0 || day === 6) return false;
  const total = istMinutesOfDay(date);
  return total >= 555 && total < 930;
}
