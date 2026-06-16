# Infra commands — `ixora infra ...`

`ixora infra` manages **infrastructure workspaces**: self-contained codebases that
declare Docker resources in TypeScript/JavaScript and bring them up or down with a
single command. It is a TypeScript port of [`agno infra`](https://docs.agno.com),
adapted to the ixora CLI.

> **Not the same as `ixora stack`.** `ixora stack` manages *your* ixora deployment
> (the AgentOS containers under `~/.ixora`). `ixora infra` manages *arbitrary*
> workspaces you author — each with its own resources, network, and lifecycle.
> Infra commands never consume `--system`/`--url`; they talk to Docker directly.

---

## Commands

| Command | What it does |
|---|---|
| `ixora infra create` | Clone a starter template into a new directory and register it as the active workspace |
| `ixora infra up [filter]` | Create the workspace's resources (network, image, volume, container) in install order |
| `ixora infra down [filter]` | Delete the workspace's resources in reverse order |
| `ixora infra patch [filter]` | Update existing resources (recreate where needed) |
| `ixora infra restart [filter]` | `down` then `up` (2-second pause between) |
| `ixora infra config` | Print the active workspace's config |
| `ixora infra delete [--infra <name>]` | Remove a workspace **record** (does not delete files) |

The workspace registry lives at `~/.ixora/infra/config.json` (active workspace +
known workspaces). Workspace resolution for `up`/`down`/`patch`:

1. a registered workspace at the current directory, else
2. a directory containing an `infra/` folder at the current directory (auto-registered), else
3. the active workspace.

---

## Defining a workspace

A workspace is any directory with an `infra/` folder containing resource modules
(`.ts`, `.mts`, `.js`, or `.mjs`). Each module exports `DockerResources` groups (and,
optionally, an `InfraSettings`). Import the building blocks from `@ibm/ixora/infra`:

```ts
// infra/resources.ts
import { DockerContainer, DockerNetwork, DockerResources } from "@ibm/ixora/infra";

const NETWORK = "ixora-demo";

export const dev = new DockerResources({
  env: "dev",
  network: NETWORK,
  resources: [
    new DockerNetwork({ name: NETWORK }),
    new DockerContainer({
      name: "ixora-demo-whoami",
      image: "traefik/whoami",
      pull: true,
      ports: { "80": 8088 },
    }),
  ],
});
```

```console
$ cd my-workspace
$ ixora infra up --dry-run        # preview the plan, touch nothing
$ ixora infra up -y               # create the network + container
$ curl localhost:8088             # the whoami service is up
$ ixora infra down -y             # remove the container (networks are kept)
```

`.ts`/`.mts` modules are transpiled on the fly (via jiti); `.js`/`.mjs` are imported
natively. Files under `ignore/`, `test/`, `tests/`, `config/`, `node_modules/`,
`secrets/`, and `example_secrets/` are skipped.

### Resource types

| Class | Maps to | Notes |
|---|---|---|
| `DockerNetwork` | a Docker network | not deleted on `down` by default (`skipDelete`) |
| `DockerImage` | a built/pulled image | builds via `docker buildx` by default; not deleted on `down` |
| `DockerVolume` | a Docker volume | |
| `DockerContainer` | a running container | set `pull: true` to pull the image first |
| `DockerApp` | a higher-level app | produces an image + network + container from app config |

Resources are created in install order (**Network → Image → Volume → Container**)
and deleted in reverse, with `dependsOn` honored within each phase.

---

## Filtering

Limit an operation to a subset of resources, either positionally as
`ENV:INFRA:GROUP:NAME:TYPE` or with flags:

```console
$ ixora infra up dev                 # only env=dev resources
$ ixora infra up dev:docker          # only env=dev, infra=docker
$ ixora infra up :::whoami           # only resources whose name matches "whoami"
$ ixora infra up -t container        # only containers
$ ixora infra down -g web            # only the "web" group
```

Empty segments are wildcards. Flags: `-e/--env`, `-i/--infra`, `-g/--group`,
`-n/--name`, `-t/--type`.

## Common options

| Option | Applies to | Meaning |
|---|---|---|
| `--dry-run` | up/down/patch/restart | Print the plan and exit without changes |
| `-y, --yes` | up/down/patch/restart | Skip the confirmation prompt |
| `-f, --force` | up/down/patch/restart | Force the operation where applicable |
| `-p, --pull` | up/patch/restart | Pull images where applicable |
| `-d, --debug` | all | Print debug logs |

---

## `create` — start from a template

```console
$ ixora infra create -t agentos-docker -n my-agentos
$ cd my-agentos
$ ixora infra up
```

Templates: `agentos-docker` (default), `agentos-aws`, `agentos-railway`. Pass
`-u/--url` to clone any git repository instead. A template that ships a top-level
`compose.yaml`/`Dockerfile` is treated as a **Docker-only** workspace — `up`/`down`
drive its Compose file directly instead of loading resource modules.

`create` also registers the workspace as a `template` system, so once it's running
it shows up in `ixora agentos` and you can target it with `ixora --system <id> …`.
Use `--port <n>` to set the container port your AgentOS listens on (default `8000`);
ixora uses it to discover the published host URL. For example, a workspace whose
`uvicorn --port 8123` publishes `9000:8123` needs `--port 8123`, and `ixora agentos`
then resolves it to `http://localhost:9000`.
