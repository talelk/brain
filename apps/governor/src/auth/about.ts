import { getInstance, setInstance, type Db } from "../db";

/** What a person says about themselves on their profile (docs/model.md, "What an agent is given"): kept as a key of `instance`, given to the agents of the goals they start. */
const aboutKey = (userId: string): string => `about:${userId}`;
export const aboutOf = (db: Db, userId: string): string | undefined => getInstance(db, aboutKey(userId));

/** Keeps it; an empty one is none. */
export function keepAbout(db: Db, userId: string, about: string): void {
  if (about === "") db.prepare("DELETE FROM instance WHERE key=?").run(aboutKey(userId));
  else setInstance(db, aboutKey(userId), about);
}

/** Who started a goal and what they say about themselves; undefined for a goal no person started, and for a person who says nothing. */
export function askerOf(db: Db, createdBy: string): { readonly name: string; readonly about: string } | undefined {
  const about = aboutOf(db, createdBy);
  const person = about === undefined ? undefined : db.prepare('SELECT name FROM "user" WHERE id=?').get(createdBy) as { name: string } | undefined;
  return about === undefined || person === undefined ? undefined : { name: person.name, about };
}
