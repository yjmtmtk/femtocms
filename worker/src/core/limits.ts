// Write limits of a key (keys.limits since schema 12): up to three `{ count, per }` entries, counted per root key.

/** The windows a limit can count in: the calendar minute, hour, day, month or year (UTC). */
export type LimitPer = "minute" | "hour" | "day" | "month" | "year";

/** At most `count` writes in each `per` window. */
export interface KeyLimit { count: number; per: LimitPer }
