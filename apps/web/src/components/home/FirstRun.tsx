import { createSignal, Show, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button, TextInput } from "@talelk/newui-atoms";
import type { WorkspaceBrief } from "@brain/contracts";
import { command, useAction } from "../../data/api";
import { usePlace } from "../../data/session";
import { human, t } from "../../i18n";
import { brainOf, brainToml, paths } from "../../lib/files";
import { isolate } from "../../lib/format";
import { modelLabel } from "../../lib/model";
import { offline } from "../../data/live";
import { Failure } from "../ui/states";
import { useHealth } from "../Readiness";
import { Icon } from "../ui/Icon";

/** Whether any agent of the workspace has a model to think with: its own, or the admin workspace's. */
export const connected = (workspace: WorkspaceBrief): boolean => workspace.snapshot.models.length > 0 || workspace.inheritedModels.length > 0;

/**
 * First run, in the place of the goal box while no model is connected: where the model is. Writes the `[[model]]` entry of `brain.toml`
 * and stores the key as a secret.
 */
export function ConnectModel(props: { workspace: WorkspaceBrief }): JSX.Element {
  const place = usePlace();
  const [url, setUrl] = createSignal("");
  const [model, setModel] = createSignal("");
  const [key, setKey] = createSignal("");
  const connect = useAction(async () => {
    const address = url().trim();
    if (key() !== "") await command("secret.set", { workspaceId: place.id(), name: "model-main", value: key() });
    const brain = brainOf(props.workspace.snapshot);
    const entry = { name: "main", provider: address.includes("anthropic") ? "anthropic" as const : "openai-compatible" as const, url: address, model: model().trim(), ...(key() !== "" ? { key: "secret:model-main" } : {}) };
    await command("file.write", { workspaceId: place.id(), files: [{ path: paths.brain, content: brainToml({ ...brain, models: [...brain.models, entry] }) }], message: "Connect a model" });
    setKey("");
    place.brief.refetch();
  });
  return (
    <section class="goal-box p-5 sm:p-6" aria-labelledby="connect-model" data-testid="connect-model">
      <div class="flex items-start gap-3">
        <span class="grid size-9 shrink-0 place-items-center rounded-full bg-accent-soft text-accent-text"><Icon name="lucide-plug-zap" class="size-5" /></span>
        <div class="min-w-0">
          <h2 id="connect-model" class="t-head text-ink">{t("first.model.title")}</h2>
          <p class="mt-0.5 t-text text-ink-2">{place.can("admin") ? t("first.model.text") : t("first.model.askAdmin")}</p>
        </div>
      </div>
      <Show when={place.can("admin")}>
        <form class="mt-4 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void connect.run(); }}>
          <div class="grid gap-3 sm:grid-cols-2">
            <TextInput size="md" label={t("first.model.url")} placeholder="https://models.example/v1" type="url" value={url()} onInput={(event) => setUrl(event.currentTarget.value)} required />
            <TextInput size="md" label={t("first.model.name")} placeholder="qwen3-coder" value={model()} onInput={(event) => setModel(event.currentTarget.value)} required />
          </div>
          <TextInput size="md" label={t("first.model.key")} description={t("first.model.key.help")} type="password" autocomplete="off" value={key()} onInput={(event) => setKey(event.currentTarget.value)} />
          <Failure error={connect.error()} />
          <div><Button type="submit" variant="solid" theme="blue" size="md" loading={connect.busy()} disabled={offline()}>{t("first.model.submit")}</Button></div>
        </form>
      </Show>
    </section>
  );
}

/** First run, step two: the base pack's sample goal, in the page's language; it waits for a model, and says which one it will use. */
export function SampleGoal(props: { workspace: WorkspaceBrief }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const hello = () => props.workspace.snapshot.plays["hello"];
  const model = (): string => { const first = props.workspace.snapshot.models[0] ?? props.workspace.inheritedModels[0]; return first ? modelLabel(first) : ""; };
  /** Whether the model answers, as Health last asked it: connected is said only of one that does. */
  const health = useHealth(() => (model() === "" ? undefined : place.id()));
  const answers = (): boolean | undefined => { const first = health.data()?.models[0]; return first?.pending ? undefined : first?.reachable; };
  const inherited = (): string | undefined => (props.workspace.snapshot.models.length === 0 ? props.workspace.inheritedModels[0]?.workspace : undefined);
  const start = useAction(async () => {
    const { taskId } = await command("task.create", { workspaceId: place.id(), play: "hello", inputs: {} });
    navigate(place.to(`/tasks/${taskId}`));
  });
  return (
    <Show when={hello()}>
      {(play) => {
        const title = (): string => human(play().translations, ["title"], play().title);
        return (
          <section class="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-card border border-rule-2 bg-sheet p-4 sm:p-5" aria-labelledby="sample-goal" data-testid="sample-goal">
            <div class="min-w-0 flex-1 basis-64">
              <h2 id="sample-goal" class="t-head text-ink">{t("first.hello.title")}</h2>
              <p class="mt-0.5 t-text text-ink-2" dir="auto">{human(play().translations, ["description"], play().description)}</p>
              <Show when={model() !== ""} fallback={<p class="mt-1 t-meta text-ink-3">{t("first.hello.after")}</p>}>
                <p class={`mt-1 flex items-center gap-1.5 t-meta ${answers() === false ? "font-medium text-bad" : "text-ink-3"}`} data-testid="sample-model">
                  <Icon name={answers() === false ? "lucide-triangle-alert" : answers() ? "lucide-check" : "lucide-circle-dashed"} class="size-3.5 shrink-0" />
                  <span>{t(answers() === false ? "first.model.silent" : answers() ? "first.model.done" : "first.model.set", { name: isolate(model()) })}</span>
                </p>
                <Show when={inherited()}>{(workspace) => <p class="t-meta text-ink-3">{t("first.model.inherited", { workspace: workspace() })}</p>}</Show>
              </Show>
            </div>
            <Button variant={model() !== "" ? "solid" : "outline"} theme="blue" size="md" loading={start.busy()} disabled={offline() || model() === ""} onClick={() => void start.run()}>{t("first.hello.start", { title: title() })}</Button>
            <Failure error={start.error()} class="basis-full" />
          </section>
        );
      }}
    </Show>
  );
}
