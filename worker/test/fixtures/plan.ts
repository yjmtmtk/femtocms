import { env } from "cloudflare:test";
import type { Env } from "../../src/env";
import { app } from "../../src/index";

/** The test env of a site on Workers Paid (the suite's own env has no PLAN: Free). */
export const paidEnv = (): Env => ({ ...(env as unknown as Env), PLAN: "paid" });

const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

/** SELF.fetch for a site on Workers Paid. */
export const paidFetch = (input: string, init?: RequestInit): Promise<Response> =>
  Promise.resolve(app.request(input, init, paidEnv(), exec()));
