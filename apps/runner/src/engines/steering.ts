import type { Direction } from "@brain/contracts";

/**
 * The directions given to an attempt while it runs (docs/model.md, "Steering a goal"), on their way into a session that can take words while
 * it runs, and the number of the latest one a session took. A renewal repeats them until they are heard: each is given once.
 */
export class Steering {
  private readonly queued: Direction[] = [];
  private send: ((direction: Direction) => void) | undefined;
  private given = 0;
  /** The number of the latest direction a session took; undefined when it took none. */
  heard: number | undefined;

  give(directions: ReadonlyArray<Direction>): void {
    for (const direction of directions) {
      if (direction.id <= this.given) continue;
      this.given = direction.id;
      if (this.send) this.send(direction);
      else this.queued.push(direction);
    }
  }
  /** A session is running: it is given what waits, and what comes from here on. */
  attach(send: (direction: Direction) => void): void {
    this.send = send;
    for (const direction of this.queued.splice(0)) send(direction);
  }
  detach(): void { this.send = undefined; }
  took(id: number): void { this.heard = Math.max(this.heard ?? 0, id); }
}

/** A direction as a session is told it. */
export const directionText = (direction: Direction): string =>
  `A direction from people, given while you work (the newest wins). Where it differs from your goal or from an earlier direction, follow it: keep what is done and still holds, and stop doing what it says to stop.\n- ${direction.author}: ${direction.text}`;
