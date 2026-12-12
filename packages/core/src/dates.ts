const dayMilliseconds = 86_400_000;

export function normalizeDate(value: string): string {
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?=$|[ T])/.exec(value);
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?=$|[ T])/.exec(value);
  const european = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?=$|[ T])/.exec(value);
  let date = iso?.[0];
  if (slash) {
    const first = slash[1]!;
    const second = slash[2]!;
    const year = slash[3]!;
    const [month, day] = Number(first) > 12 ? [second, first] : [first, second];
    date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  } else if (european) {
    const day = european[1]!;
    const month = european[2]!;
    const year = european[3]!;
    date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  const timestamp = date ? Date.parse(date + "T00:00:00Z") : NaN;
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) {
    throw new Error("Expected a valid transaction date");
  }
  return date!;
}

export function daysApart(left: string, right: string): number {
  return Math.abs(Date.parse(left) - Date.parse(right)) / dayMilliseconds;
}

export function monthEnd(period: string): string {
  const start = normalizeDate(period + "-01");
  const date = new Date(start);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}
