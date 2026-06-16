/**
 * `@ibm/ixora/infra` — the public library workspace resource files import to
 * declare infrastructure. A faithful TypeScript port of agno-infra's resource
 * model, driven by `ixora infra <command>`.
 *
 * Example `infra/resources.ts`:
 *
 *   import { DockerResources, DockerContainer } from "@ibm/ixora/infra";
 *
 *   export const dev = new DockerResources({
 *     env: "dev",
 *     resources: [
 *       new DockerContainer({ name: "whoami", image: "traefik/whoami", ports: { "80": 8080 } }),
 *     ],
 *   });
 */

// Base abstractions
export { InfraBase, type InfraBaseOptions } from "./base/base.js";
export {
  InfraResource,
  isInfraResource,
  type InfraResourceOptions,
} from "./base/resource.js";
export {
  InfraResources,
  isInfraResources,
  type InfraResourcesOptions,
  type CreateResourcesOptions,
  type ResourceCount,
} from "./base/resources.js";
export { InfraApp, isInfraApp, type InfraAppOptions } from "./base/app.js";
export type { ContainerContext } from "./base/context.js";

// Settings & enums
export { InfraSettings, isInfraSettings, type InfraSettingsOptions } from "./settings.js";
export {
  InfraStarterTemplate,
  INFRA_STARTER_TEMPLATES,
  isInfraStarterTemplate,
} from "./enums.js";

// Docker backend
export { DockerApiClient } from "./docker/api-client.js";
export type { DockerBuildContext } from "./docker/context.js";
export {
  DockerResources,
  type DockerResourcesOptions,
} from "./docker/resources.js";
export { DockerResource, type DockerResourceOptions } from "./docker/resource/base.js";
export { DockerNetwork, type DockerNetworkOptions } from "./docker/resource/network.js";
export { DockerVolume, type DockerVolumeOptions } from "./docker/resource/volume.js";
export { DockerImage, type DockerImageOptions } from "./docker/resource/image.js";
export { DockerContainer, type DockerContainerOptions } from "./docker/resource/container.js";
export { DockerApp, type DockerAppOptions } from "./docker/app/base.js";

// Resource-filter helper (also used by the CLI)
export { parseResourceFilter, type ParsedResourceFilter } from "./resource-filter.js";
