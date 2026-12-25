# Keyrus Brain

Brain runs agents on your projects and keeps a record you can trust: what ran, what it
cost, what was checked, and who approved.

You give it a goal. It turns the goal into tasks, runs each on an agent in a sandbox,
has every result checked by something other than the agent that produced it, and asks
you before anything with an effect leaves the sandbox. Code changes arrive as pull
requests.

## The model in one minute

A **workspace** is a folder that is a git repository. It lists the **projects** it works
on and holds its **agents**, **tools**, **Plays**, **skills** and **memory** as plain
files. **Packs** are bundles of those you can pick from. A **task** is a goal and its
result.

The whole model is one page: [docs/model.md](docs/model.md). How it is built:
[docs/architecture.md](docs/architecture.md). The words: [GLOSSARY.md](GLOSSARY.md).

The files follow published formats, so other tools read them: a pack is an Agent Plugins
folder, a skill is in the Agent Skills format and memory is an Open Knowledge Format
bundle.

## Start

Requirements: Linux, Node 24, pnpm 12, git, and Docker for the sandboxes.

```bash
pnpm install --frozen-lockfile
pnpm brain start                        # the Governor, the git store, the launcher and one runner
BRAIN_PROFILE=fixture pnpm brain start  # or: try it with no Docker and no model
```

Open the printed link, create your account, and connect a model. Brain has made a
workspace named Starter; start its "Say hello" Play to see a goal become a checked result.

`pnpm brain stop | status | logs | backup [file] | restore <file> | audit-verify` do the
rest. `start`, `stop` and `restore` refuse a Brain another checkout started (a worktree would otherwise stop the main one) unless `BRAIN_HOME` is set or `--force` is given. Data is in `~/.local/share/brain` (`BRAIN_HOME`); the port is 3100 (`BRAIN_PORT`). Agents reach only the hosts a
workspace names, and no command runs on your machine unless you list it in `<BRAIN_HOME>/host-commands.json`
(`deploy/host-commands.example.json` shows the form).
Agents run on the `pi` engine unless `BRAIN_ENGINES` names others. Every environment
variable is in [docs/environment.md](docs/environment.md).
`pnpm brain runner --governor <address> --token-file <file>` lends this machine to another
Brain as a runner.

To work on your own code, create a workspace, pick a pack, add a repository, and type a
goal.

## Write packs and tools

[packs/README.md](packs/README.md) describes the packs Brain ships and the shape of a pack.
The form of each definition file is published as JSON Schema in
[docs/schemas](docs/schemas). `pnpm brain check <folder>` loads a workspace or pack folder
as Brain would and runs each tool's `test.sh`, offline. `pnpm brain mcp-tools <url> --system
<name>` writes the tools of an MCP server as tool folders.

## Connect other systems

- An admin makes an **API token** for one workspace, with which another system starts and
  follows work. [docs/openapi.json](docs/openapi.json) publishes the API.
- A workspace's `[webhook]` is sent what Teams is sent, as signed CloudEvents.
- People start goals, answer questions and hear of results from **Telegram**. Make a bot with
  @BotFather and start the Governor with its token in `BRAIN_TELEGRAM_TOKEN`; an admin turns it on
  for a workspace in Settings, Connections (`telegram = true`), and each person links their chat on their
  profile. Links open where `BRAIN_BASE_URL` says, so it must be an address their phone reaches.
- [apps/mcp](apps/mcp/README.md) is an MCP server with which your own Claude plans work in a
  running Brain and optimises it.

## Develop

```bash
pnpm verify        # lint (ESLint, Biome, knip), typecheck, unit, runner, core and e2e tests, the pack tools' test.sh, complexity and resource budgets
pnpm test:browser  # the first-time-user walkthrough in a real browser
pnpm bench         # the reliability benchmark: fifteen scenarios, no model (docs/wiki/reliability-benchmark.md)
pnpm bench:resources  # memory, processor, response times and first screens of a bundled Brain (a few minutes)
pnpm docs:gen      # writes docs/environment.md, docs/openapi.json and docs/schemas from the code
```

`pnpm verify` fails when the product grows past the budget in
[docs/complexity.json](docs/complexity.json): tables, commands and queries, glossary
terms, screens, step fields, destinations; or past the resource budget in
[docs/resources.json](docs/resources.json): web weight, query plans, statements per piece of work and one SQLite file.
