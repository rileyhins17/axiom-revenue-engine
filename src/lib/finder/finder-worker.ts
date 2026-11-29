import type { FinderEnv } from "@/lib/finder/finder-config";
import { runFinderStep } from "@/lib/finder/finder-run";
import type { ProspectDb } from "@/lib/revenue-engine/engine-prospects-d1";

/** The scheduled entry point. Does nothing, not even a database read, unless FINDER_ENABLED is "true". */
export function runFinderCron(env: FinderEnv & { DB: ProspectDb }) {
  return runFinderStep(env.DB, env, { fetch: (url, init) => fetch(url, init), now: new Date(), newId: () => crypto.randomUUID() });
}
