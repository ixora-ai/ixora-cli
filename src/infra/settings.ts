/**
 * Settings usable by any resource in the infrastructure. Port of agno's
 * InfraSettings. A workspace declares one (e.g. in `infra/settings.ts`) and
 * exports it; the loader picks it up by brand.
 */
export interface InfraSettingsOptions {
  infraName: string;
  infraRoot: string;

  infraRepo?: string | null;
  defaultEnv?: string | null;
  defaultInfra?: string | null;

  imageRepo?: string;
  imageName?: string | null;
  buildImages?: boolean;
  pushImages?: boolean;
  skipImageCache?: boolean;
  forcePullImages?: boolean;

  testEnv?: string;
  testKey?: string | null;
  devEnv?: string;
  devKey?: string | null;
  stgEnv?: string;
  stgKey?: string | null;
  prdEnv?: string;
  prdKey?: string | null;

  continueOnCreateFailure?: boolean;
  continueOnDeleteFailure?: boolean;
  continueOnPatchFailure?: boolean;
  useCache?: boolean;

  awsRegion?: string | null;
  awsProfile?: string | null;
  awsSubnetIds?: string[];
  awsPublicSubnets?: string[];
  awsPrivateSubnets?: string[];
  awsSecurityGroupIds?: string[];
}

const INFRA_SETTINGS_DEFAULTS = {
  infraRepo: null,
  defaultEnv: "dev",
  defaultInfra: null,
  imageRepo: "ixora",
  imageName: null,
  buildImages: false,
  pushImages: false,
  skipImageCache: false,
  forcePullImages: false,
  testEnv: "test",
  testKey: null,
  devEnv: "dev",
  devKey: null,
  stgEnv: "stg",
  stgKey: null,
  prdEnv: "prd",
  prdKey: null,
  continueOnCreateFailure: false,
  continueOnDeleteFailure: true,
  continueOnPatchFailure: false,
  useCache: true,
  awsRegion: null,
  awsProfile: null,
  awsSubnetIds: [] as string[],
  awsPublicSubnets: [] as string[],
  awsPrivateSubnets: [] as string[],
  awsSecurityGroupIds: [] as string[],
};

export class InfraSettings {
  declare infraName: string;
  declare infraRoot: string;
  declare infraRepo: string | null;
  declare defaultEnv: string | null;
  declare defaultInfra: string | null;

  declare imageRepo: string;
  declare imageName: string | null;
  declare buildImages: boolean;
  declare pushImages: boolean;
  declare skipImageCache: boolean;
  declare forcePullImages: boolean;

  declare testEnv: string;
  declare testKey: string | null;
  declare devEnv: string;
  declare devKey: string | null;
  declare stgEnv: string;
  declare stgKey: string | null;
  declare prdEnv: string;
  declare prdKey: string | null;

  declare continueOnCreateFailure: boolean;
  declare continueOnDeleteFailure: boolean;
  declare continueOnPatchFailure: boolean;
  declare useCache: boolean;

  declare awsRegion: string | null;
  declare awsProfile: string | null;
  declare awsSubnetIds: string[];
  declare awsPublicSubnets: string[];
  declare awsPrivateSubnets: string[];
  declare awsSecurityGroupIds: string[];

  constructor(opts: InfraSettingsOptions) {
    if (!opts.infraName) throw new Error("`infraName` is required");
    if (!opts.infraRoot) throw new Error("`infraRoot` is required");
    Object.assign(this, INFRA_SETTINGS_DEFAULTS, opts);
    this.validateAndSetKeys();
    this.validateAndSetSubnetIds();
  }

  get __infraKind(): "settings" {
    return "settings";
  }

  private validateAndSetKeys(): void {
    if (this.testKey == null) this.testKey = `${this.infraName}-${this.testEnv}`;
    if (this.devKey == null) this.devKey = `${this.infraName}-${this.devEnv}`;
    if (this.stgKey == null) this.stgKey = `${this.infraName}-${this.stgEnv}`;
    if (this.prdKey == null) this.prdKey = `${this.infraName}-${this.prdEnv}`;
  }

  private validateAndSetSubnetIds(): void {
    if (this.awsSubnetIds.length === 0) {
      this.awsSubnetIds = [...this.awsPublicSubnets, ...this.awsPrivateSubnets];
    }
  }
}

export function isInfraSettings(o: unknown): o is InfraSettings {
  return (
    o != null &&
    typeof o === "object" &&
    (o as { __infraKind?: unknown }).__infraKind === "settings"
  );
}
