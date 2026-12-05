import { createSignal, For, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Attempt, AttemptContext } from "@brain/contracts";
import { t, tKey, tn } from "../i18n";
import { cpus, memory } from "../lib/amounts";
import { count, listed } from "../lib/format";
import { Keyed } from "../lib/keyed";
import { Disclosure } from "./ui/Disclosure";

/** What each run was given (docs/model.md, "What an agent is given"): the size of every part, and what was left out and why. */

/** The runs listed before the person asks for the earlier ones. */
const SHOWN = 6;
const characters = (n: number): string => tn("given.chars", n, { n: count(n) });

function Given(props: { attempt: Attempt; given: AttemptContext }): JSX.Element {
  /** What the work had no use for is said in one line; every other omission has its own. */
  const unneeded = (): AttemptContext["omitted"] => props.given.omitted.filter((one) => one.why === "not-needed");
  const cut = (): AttemptContext["omitted"] => props.given.omitted.filter((one) => one.why !== "not-needed");
  return (
    <div class="flex flex-col gap-3 pb-2" data-testid="given">
      <Show when={props.attempt.reserve}>{(reserve) => <p class="t-meta text-ink-3">{t("given.sandbox", { memory: memory(reserve().memoryMb), cpus: cpus(reserve().cpuMillicores) })}</p>}</Show>
      <Show when={props.given.tools}>{(tools) => <p class="t-text text-ink-2">{t("given.tools", { presented: tools().presented, of: tools().of })}</p>}</Show>
      <table class="w-full max-w-md t-text">
        <thead class="t-meta text-ink-3"><tr class="border-b border-rule"><th scope="col" class="py-1 pe-3 text-start font-medium">{t("given.part")}</th><th scope="col" class="py-1 text-end font-medium">{t("given.size")}</th></tr></thead>
        <tbody>
          <For each={props.given.parts}>
            {(part) => (
              <tr class="border-b border-rule last:border-b-0">
                <th scope="row" class="py-1 pe-3 text-start font-normal text-ink">{t(`given.part.${part.part}`)}<Show when={part.count !== undefined}> <span class="text-ink-3 tabular-nums">({count(part.count ?? 0)})</span></Show></th>
                <td class="py-1 text-end tabular-nums text-ink-2">{count(part.chars)}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <div>
        <h5 class="mb-1 t-meta font-semibold text-ink-3">{t("given.left")}</h5>
        <Show when={props.given.omitted.length > 0} fallback={<p class="t-text text-ink-2">{t("given.left.none")}</p>}>
          <ul class="flex flex-col gap-1.5">
            <For each={cut()}>
              {(omitted) => (
                <li class="t-text text-ink-2">
                  <span class="font-medium text-ink">{t(`given.part.${omitted.part}`)}</span>: {t(`given.why.${omitted.why}`)}
                  <Show when={omitted.chars > 0}><span class="block t-meta text-ink-3">{t("given.left.count", { count: count(omitted.count), chars: characters(omitted.chars) })}</span></Show>
                  <Show when={omitted.file}>{(file) => <span class="block t-meta text-ink-3">{t("given.left.file")}
                    <Disclosure summary={<span class="font-normal">{t("given.left.where")}</span>}><code class="t-code code-ltr break-all" dir="ltr">.workspace/context/{file()}</code></Disclosure>
                  </span>}</Show>
                </li>
              )}
            </For>
            <Show when={unneeded().length > 0}>
              <li class="t-text text-ink-2">{t("given.notNeeded", { what: listed(unneeded().map((one) => tKey(`given.short.${one.part}`, one.part, { n: count(one.count) }))) })}</li>
            </Show>
          </ul>
        </Show>
      </div>
    </div>
  );
}

/** The runs of a record that were given a task to read, each closed until asked, in the order of the runs table; the latest shown. */
export function GivenRuns(props: { attempts: readonly Attempt[] }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const given = (): Attempt[] => props.attempts.filter((attempt) => attempt.context !== undefined);
  const shown = (): Attempt[] => (all() ? given() : given().slice(-SHOWN));
  return (
    <Show when={given().length > 0}>
      <div>
        <h4 class="mb-1 t-meta font-semibold text-ink-3">{t("given.title")}</h4>
        <p class="mb-1 max-w-[62ch] t-meta text-ink-3">{t("given.text")}</p>
        <Show when={given().length > shown().length}><Button variant="ghost" size="sm" class="mb-1" onClick={() => setAll(true)}>{t("evidence.more", { n: given().length - shown().length })}</Button></Show>
        <Keyed each={shown()} by={(attempt) => attempt.id}>
          {(attempt) => (
            <Disclosure class="border-b border-rule py-2 last:border-b-0"
              summary={<><span class="min-w-0 truncate font-normal text-ink">{t("given.run", { n: props.attempts.findIndex((one) => one.id === attempt().id) + 1, agent: attempt().agent })} · {t(`attempt.kind.${attempt().replan ? "replan" : attempt().kind}`)}</span><span class="ms-auto whitespace-nowrap ps-2 font-normal text-ink-3 tabular-nums">{characters(attempt().context?.chars ?? 0)}</span></>}>
              <Show when={attempt().context}>{(context) => <Given attempt={attempt()} given={context()} />}</Show>
            </Disclosure>
          )}
        </Keyed>
      </div>
    </Show>
  );
}
