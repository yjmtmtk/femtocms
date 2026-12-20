import { ApiError } from "../client";
import { notReachedWorker, type ImportStep } from "../commands/transfer";
import { compareVersions } from "./upgrade-notes";

// For up to about a minute after cf uploads a Worker, a request can reach an edge that does not run it yet: the platform's
// own 404 page, error 1042, no connection at all, or the Worker that ran before.
const WORKER_UP_INTERVAL_MS = 2000;
const WORKER_UP_TIMEOUT_MS = 60_000;

/**
 * True for an answer from an edge that does not run a Worker deployed a moment ago yet: the platform's own 404 page (no
 * femtocms JSON error in it) or no connection at all. A 404 that femtocms answered is a real answer.
 */
export function isColdEdge(e: unknown): boolean {
  if (e instanceof ApiError) return notReachedWorker(e);
  return e instanceof Error && e.message.startsWith("Could not connect");
}

const WAITING = "Waiting for the new Worker to answer at ";

/**
 * Runs each step it is given again while the new Worker is not up yet (isColdEdge, or the step's own narrower `retryIf`),
 * every 2 s, for up to a minute shared by all its steps. The minute counts the failed tries and the pauses by the clock
 * (`now`), at least 2 s a pause, so slow tries cannot stretch it; a step that succeeds, however long, uses none of it.
 * Any other failure, and the last one, is thrown as it is.
 */
export function waitForWorker(
  url: string, sleep: (ms: number) => Promise<void>, log: (s: string) => void, now: () => number = Date.now,
): ImportStep {
  let spent = 0;
  const say = waitingOnce(log);
  return async (step, retryIf = isColdEdge) => {
    for (;;) {
      const began = now();
      try {
        return await step();
      } catch (e) {
        if (!retryIf(e)) throw e;
        spent += Math.max(0, now() - began);
        if (spent >= WORKER_UP_TIMEOUT_MS) throw e;
        say(`${WAITING}${url}`);
        const paused = now();
        await sleep(WORKER_UP_INTERVAL_MS);
        spent += Math.max(WORKER_UP_INTERVAL_MS, now() - paused);
      }
    }
  };
}

/** `log` that prints the waiting line only the first time: one command may wait several times (version, emptiness, move). */
export function waitingOnce(log: (s: string) => void): (s: string) => void {
  let said = false;
  return (s) => {
    if (s.startsWith(WAITING)) {
      if (said) return;
      said = true;
    }
    log(s);
  };
}

/** GET /api did not come from the Worker just deployed. */
class NotYet extends Error {}

/**
 * After cf uploaded the Worker that runs `version`, waits until `GET <url>/api` answers that version (waitForWorker: every
 * 2 s, up to a minute), so the steps after the upload talk to it. Not yet: no connection, an answer that is not JSON (the
 * platform's 404 page, error 1042, a 5xx page: whatever its status, since femtocms answers every /api request with JSON and
 * a read is safe to send again), or an older version. Any other answer, such as a femtocms JSON error, ends the wait at once.
 * Never throws: when the minute is over it says so in one line, with the last answer it got, and returns false; the
 * caller goes on (its later requests have their own error handling).
 */
export async function waitForVersion(
  url: string, version: string,
  o: { fetch: typeof fetch; sleep: (ms: number) => Promise<void>; log: (s: string) => void; now?: () => number },
): Promise<boolean> {
  const base = url.replace(/\/+$/, "");
  const ask = async () => {
    let res: Response;
    try {
      res = await o.fetch(`${base}/api`, { signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      throw new NotYet(`no connection (${(e as Error).message})`);
    }
    let body: { version?: unknown } | null;
    try {
      body = JSON.parse(await res.text()) as { version?: unknown } | null;
    } catch {
      throw new NotYet(`HTTP ${res.status}, not JSON`);
    }
    const answered = res.ok && typeof body?.version === "string" ? body.version : null;
    if (answered !== null && (compareVersions(answered, version) ?? 0) < 0) throw new NotYet(`version ${answered}`);
  };
  try {
    await waitForWorker(url, o.sleep, o.log, o.now)(ask, (e) => e instanceof NotYet);
    return true;
  } catch (e) {
    if (!(e instanceof NotYet)) throw e;
    o.log(`The new version (${version}) does not answer everywhere at ${url} yet (last answer: ${e.message}); continuing`);
    return false;
  }
}
