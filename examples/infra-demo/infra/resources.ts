import { DockerContainer, DockerNetwork, DockerResources } from "@ibm/ixora/infra";

/**
 * A minimal Ixora infra workspace. `ixora infra up` (run from this directory)
 * loads every exported InfraResources group and creates the declared resources
 * in install order (Network → Image → Volume → Container).
 *
 * Try it:
 *   ixora infra up --dry-run        # show what would be created
 *   ixora infra up -y               # create the network + whoami container
 *   ixora infra down -y             # remove the container (network is kept)
 */
const NETWORK = "ixora-demo";

export const dev = new DockerResources({
  env: "dev",
  network: NETWORK,
  resources: [
    new DockerNetwork({ name: NETWORK }),
    new DockerContainer({
      name: "ixora-demo-whoami",
      image: "traefik/whoami",
      pull: true, // pull the image if it isn't present locally
      ports: { "80": 8088 },
    }),
  ],
});
