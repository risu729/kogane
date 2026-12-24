export const ORIGIN = "https://point.recruit.co.jp";

export const RECRUIT_POINT_SOURCE = "recruit-point";
export const RECRUIT_POINT_PRODUCER = "collector-recruit-point";
export const PONTA_SOURCE = "ponta";
export const PONTA_PRODUCER = "collector-ponta";

/** The two read-only member pages. Each is one connection with its own daily
 * job, sign-in and run, because each page starts its own login request and a
 * failure of one must not decide what the other published. */
export const INQUIRIES = {
  [RECRUIT_POINT_SOURCE]: {
    identity: {
      source: RECRUIT_POINT_SOURCE,
      producer: RECRUIT_POINT_PRODUCER,
    },
    page: ORIGIN + "/point/balanceRef/",
    unitKey: "balances",
    artifactKey: "balances.json",
    cron: "50 22 * * *",
  },
  [PONTA_SOURCE]: {
    identity: {
      source: PONTA_SOURCE,
      producer: PONTA_PRODUCER,
    },
    page: ORIGIN + "/point/pwbBalanceRef/",
    unitKey: "balance",
    artifactKey: "balance.json",
    cron: "5 23 * * *",
  },
} as const;
export type Source = keyof typeof INQUIRIES;

/** The connection a job's trigger names. Any other trigger names none. */
export function sourceForCron(cron: string): Source | null {
  for (const source of [RECRUIT_POINT_SOURCE, PONTA_SOURCE] as const)
    if (INQUIRIES[source].cron === cron) return source;
  return null;
}
