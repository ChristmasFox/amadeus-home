export const DAY = 86_400_000;
const offset = 8 * 3_600_000;

export function shanghaiDay(timestamp: number): string {
  const date = new Date(timestamp + offset);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
}

export function shanghaiMinute(timestamp: number): number {
  return Math.floor(((timestamp + offset) % DAY) / 60_000);
}

export function validDay(day: string) {
  return /^\d{4}-\d\d-\d\d$/u.test(day) && shanghaiDay(Date.parse(day)) === day;
}

export function dayValidator() {
  let last: string | undefined;
  return (day: string) => {
    if (day === last) return true;
    if (!validDay(day)) return false;
    last = day;
    return true;
  };
}
