import { getInstance, setInstance, type Db } from "../db";

/** What a person says about themselves on their profile (docs/model.md, "What an agent is given"): kept as a key of `instance`, given to the agents of the goals they start. */
const aboutKey = (userId: string): string => `about:${userId}`;
export const aboutOf = (db: Db, userId: string): string | undefined => getInstance(db, aboutKey(userId));

/** Keeps it; an empty one is none. */
export function keepAbout(db: Db, userId: string, about: string): void {
  if (about === "") db.prepare("DELETE FROM instance WHERE key=?").run(aboutKey(userId));
  else setInstance(db, aboutKey(userId), about);
}

/** Who started the goal and what they say about themselves; undefined for a goal no person started, and for a person who says nothing. One read, as it is made for every attempt offered. */
export const askerOf = (db: Db, goalId: string): { readonly name: string; readonly about: string } | undefined =>
  db.prepare(`SELECT u.name AS name, i.value AS about FROM tasks t JOIN "user" u ON u.id=t.created_by JOIN instance i ON i.key='about:' || t.created_by WHERE t.id=?`).get(goalId) as { name: string; about: string } | undefined;
