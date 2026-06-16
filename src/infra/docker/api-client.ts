import Docker from "dockerode";

/**
 * Lazily creates and holds a single dockerode client. Port of agno's
 * DockerApiClient (which wraps docker-py). With no base URL, dockerode reads
 * DOCKER_HOST or falls back to the default local socket.
 */
export class DockerApiClient {
  baseUrl: string | null;
  timeout: number;
  private _apiClient: Docker | null = null;

  constructor(opts: { baseUrl?: string | null; timeout?: number } = {}) {
    this.baseUrl = opts.baseUrl ?? null;
    // dockerode timeout is in ms; agno's default is 30s.
    this.timeout = opts.timeout ?? 30_000;
  }

  createApiClient(): Docker {
    if (this.baseUrl == null) {
      return new Docker({ timeout: this.timeout });
    }
    if (this.baseUrl.startsWith("unix://")) {
      return new Docker({
        socketPath: this.baseUrl.slice("unix://".length),
        timeout: this.timeout,
      });
    }
    if (this.baseUrl.startsWith("/")) {
      return new Docker({ socketPath: this.baseUrl, timeout: this.timeout });
    }
    try {
      const url = new URL(this.baseUrl);
      return new Docker({
        host: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        protocol: (url.protocol.replace(":", "") as "http" | "https") || undefined,
        timeout: this.timeout,
      });
    } catch {
      return new Docker({ timeout: this.timeout });
    }
  }

  get apiClient(): Docker {
    if (this._apiClient == null) this._apiClient = this.createApiClient();
    return this._apiClient;
  }
}
