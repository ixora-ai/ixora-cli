# `ixora workspace`

`ixora workspace` manages *workspaces*: directories that declare Docker resources (networks, images, volumes, containers) in TypeScript or JavaScript. `ixora workspace up` creates the resources and `down` removes them. It is a TypeScript port of [`agno infra`](https://docs.agno.com).

> **Gated.** `workspace` is off by default and hidden from `ixora --help`. Turn it on with `ixora features enable workspace`, or set `IXORA_FEATURE_WORKSPACE=1`. See [Features](features.md).

A workspace is not your Ixora stack. `ixora stack` manages the Ixora containers under `~/.ixora`. `ixora workspace` manages workspaces you write, each with its own resources and lifecycle. Workspace commands talk to Docker directly and ignore `--instance` and `--url`.

---

## Commands

| Command | What it does |
|---|---|
| `create` | Clone a starter template into a new directory and make it the active workspace. |
| `up [filter]` | Create the workspace's resources: networks, then images, volumes, containers. |
| `down [filter]` | Delete the resources, in reverse order. |
| `patch [filter]` | Update existing resources, recreating them where needed. |
| `restart [filter]` | `down`, a 2-second pause, then `up`. |
| `config` | Print the active workspace's configuration. |
| `delete [--name <name>]` | Remove a workspace from the registry. Its files stay. |

The registry of workspaces, and which one is active, is `~/.ixora/infra/config.json`.

`up`, `down` and `patch` act on the first match:

1. a registered workspace at the current directory;
2. the current directory, if it has an `infra/` folder (it is registered on the spot);
3. the active workspace.

---

## Define a workspace

A workspace is a directory with an `infra/` folder of resource modules (`.ts`, `.mts`, `.cts`, `.js`, `.mjs` or `.cjs`). Each module exports `DockerResources` groups, and optionally an `InfraSettings`. Import them from `@ibm/ixora/infra`:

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

```bash
cd my-workspace
ixora workspace up --dry-run     # print the plan, change nothing
ixora workspace up -y            # create the network and the container
curl localhost:8088              # the whoami service answers
ixora workspace down -y          # remove the container; the network stays
```

TypeScript modules are compiled on load (with jiti); JavaScript modules are imported as is. These folders are skipped: `ignore`, `test`, `tests`, `config`, `node_modules`, `secrets`, `example_secrets`, `__pycache__`, `.git`.

### Resource types

| Class | Creates | Notes |
|---|---|---|
| `DockerNetwork` | a Docker network | Kept on `down` by default (`skipDelete`). |
| `DockerImage` | an image, built or pulled | Builds with `docker buildx` by default. Kept on `down`. |
| `DockerVolume` | a Docker volume | |
| `DockerContainer` | a running container | Set `pull: true` to pull the image first. |
| `DockerApp` | an image, a network and a container | Built from one app configuration. |

Resources are created in the order network, image, volume, container, and deleted in reverse. `dependsOn` is honored within each type.

### Compose workspaces

When the current directory, or the active workspace's directory, has a Compose file (`compose.yaml`, `compose.yml`, `docker-compose.yaml` or `docker-compose.yml`), `up` runs `docker compose up -d --build` on it and `down` runs `docker compose down`. No resource modules are loaded.

---

## Filter resources

Limit a command to some resources with a positional filter, `ENV:INFRA:GROUP:NAME:TYPE`, or with flags. An empty segment matches everything.

```bash
ixora workspace up dev                 # env "dev"
ixora workspace up dev:docker          # env "dev", infra "docker"
ixora workspace up :::whoami           # resources whose name matches "whoami"
ixora workspace up -t container        # containers only
ixora workspace down -g web            # the "web" group only
```

The flags are `-e, --env`, `--infra`, `-g, --group`, `-n, --name` and `-t, --type`. Write `--infra` in full: the short form `-i`, listed in `--help`, is read as the global `--instance` and does not filter.

## Options

| Option | Commands | Purpose |
|---|---|---|
| `--dry-run` | `up`, `down`, `patch`, `restart` | Print the plan and change nothing. |
| `-y, --yes` | `up`, `down`, `patch`, `restart` | Skip the confirmation prompt. |
| `-f, --force` | `up`, `down`, `patch`, `restart` | Force the operation where it applies. |
| `-p, --pull` | `up`, `patch`, `restart` | Pull images where it applies. |
| `-d, --debug` | all | Print debug logs. |

---

## `create`: start from a template

```bash
ixora workspace create -t ibmi-agentos-docker -n my-agentos
cd my-agentos
ixora workspace up
```

| Option | Purpose |
|---|---|
| `-t, --template <template>` | `ibmi-agentos-docker` or `ibmi-agentos-openshift`. Without it, `create` asks, with `ibmi-agentos-docker` preselected. |
| `-n, --name <name>` | The new directory's name. |
| `-u, --url <url>` | Clone this git repository instead of a template. |
| `--port <port>` | The container port the workspace's AgentOS listens on (default `8000`). |

`create` also registers the workspace as an instance of kind `workspace`. Once it runs, it appears in `ixora instances` and you can target it with `ixora --instance <id> …`. The CLI finds its URL from the port the Compose file publishes for `--port`. For example, a workspace whose AgentOS runs `uvicorn --port 8123` and publishes `9000:8123` needs `--port 8123`; `ixora instances` then shows `http://localhost:9000`.
