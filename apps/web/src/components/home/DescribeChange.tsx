import { lazy, Suspense, Show, type JSX } from "solid-js";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { Disclosure } from "../ui/Disclosure";
import { canSetUp } from "./setup";
import { connected } from "./FirstRun";

/** The goal box fixed to a change of the workspace: it is Home's, and comes only to a page that offers it. */
export const ChangeBox = lazy(async () => ({ default: (await import("./GoalBox")).GoalBox }));

/** "Describe a change", at the top of the pages a change in plain words would touch: closed until an admin asks for it. */
export function DescribeChange(): JSX.Element {
  const place = usePlace();
  return (
    <Show when={place.summary().status === "active" && place.can("admin") ? place.brief.data() : undefined}>
      {(workspace) => (
        <Show when={connected(workspace()) && canSetUp(workspace().snapshot)}>
          <Disclosure class="mb-4" summary={t("goal.setup.describe")}>
            <Suspense><ChangeBox plays={workspace().snapshot.plays} only="change" onClear={() => undefined} /></Suspense>
          </Disclosure>
        </Show>
      )}
    </Show>
  );
}
