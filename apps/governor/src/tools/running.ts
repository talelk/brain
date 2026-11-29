import type { Db } from "../db";

/**
 * The calls this Governor is carrying out itself right now, by the id of their row. A call that is recorded as being carried out and is not
 * here was cut off by a stop of the Governor.
 */
const held = new WeakMap<Db, Set<string>>();
const of = (db: Db): Set<string> => {
  let set = held.get(db);
  if (!set) held.set(db, (set = new Set()));
  return set;
};
export const running = {
  has: (db: Db, callId: string): boolean => of(db).has(callId),
  add: (db: Db, callId: string): void => void of(db).add(callId),
  delete: (db: Db, callId: string): void => void of(db).delete(callId),
};
