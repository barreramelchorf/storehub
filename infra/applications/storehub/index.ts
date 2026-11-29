import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { createHelmReleases } from "./helm";
import { createAppResources } from "./kubernetes";
import { createDataV2, parseDataBackend } from "./data-v2";

const config = new pulumi.Config();
const stack = pulumi.getStack();

// --- Config ---
const platformDomain = config.require("platformDomain");
const version = config.require("version");
const migrationsVersion = config.require("migrationsVersion");

// Image refs built from version tags
const apiImage = `ghcr.io/barreramelchorf/storehub-api:${version}`;
const webImage = `ghcr.io/barreramelchorf/storehub-web:${version}`;
const migrateImage = `ghcr.io/barreramelchorf/storehub-migrate:${migrationsVersion}`;

// --- Secrets ---
const postgresPassword = config.requireSecret("postgresPassword");
const redisPassword = config.requireSecret("redisPassword");
const jwtSecret = config.requireSecret("jwtSecret");
const minioRootPassword = config.requireSecret("minioRootPassword");
const ghcrToken = config.requireSecret("ghcrToken");

// --- Namespaces ---
const dataNs = new k8s.core.v1.Namespace("data", {
  metadata: { name: `storehub-data-${stack}` },
});

const platformNs = new k8s.core.v1.Namespace("platform", {
  metadata: { name: `storehub-${stack}` },
});

// --- Data backend selection (config-driven, never by stack name; TECH_DEBT SEC-2) ---
// dataBackend: which services the app connects to (legacy = Bitnami charts, v2 = data-v2).
// legacyDataServices: whether the Bitnami charts exist at all. Turning it off DELETES them,
// including the MinIO PVC (local-path reclaimPolicy Delete): back up first.
const dataBackend = parseDataBackend(config.get("dataBackend"));
const legacyDataServices = config.getBoolean("legacyDataServices") ?? true;
if (!legacyDataServices && dataBackend === "legacy") {
  throw new Error("storehub:legacyDataServices=false requires storehub:dataBackend=v2");
}

// --- Legacy Helm Charts (Bitnami postgres, redis, minio) ---
if (legacyDataServices) {
  createHelmReleases({
    dataNamespace: dataNs.metadata.name,
    postgresPassword,
    redisPassword,
    minioRootPassword,
  });
}

// --- Data v2 (official Postgres, Garage, official Redis) ---
const postgresV2Password = config.requireSecret("postgresV2Password");
const redisV2Password = config.requireSecret("redisV2Password");
const garageAccessKey = config.requireSecret("garageAccessKey");
const garageSecretKey = config.requireSecret("garageSecretKey");
const dataV2 = createDataV2({
  namespace: dataNs.metadata.name,
  postgresPassword: postgresV2Password,
  redisPassword: redisV2Password,
  garageRpcSecret: config.requireSecret("garageRpcSecret"),
  garageAdminToken: config.requireSecret("garageAdminToken"),
  garageAccessKey,
  garageSecretKey,
});

// Certs issued per-host via HTTP-01 (cert-manager annotation on Ingress)
// Wildcard not possible without DNS-01 webhook for Hostinger

// --- Connection strings ---
const useV2 = dataBackend === "v2";
const postgresHost = useV2 ? "postgres-v2" : "postgresql";
const databaseUrl = useV2
  ? pulumi.interpolate`postgres://postgres:${postgresV2Password}@postgres-v2.${dataNs.metadata.name}.svc.cluster.local:5432/storehub`
  : pulumi.interpolate`postgres://postgres:${postgresPassword}@postgresql.${dataNs.metadata.name}.svc.cluster.local:5432/storehub`;
const redisUrl = useV2
  ? pulumi.interpolate`redis://:${redisV2Password}@redis-v2.${dataNs.metadata.name}.svc.cluster.local:6379`
  : pulumi.interpolate`redis://:${redisPassword}@redis-master.${dataNs.metadata.name}.svc.cluster.local:6379`;
const minioEndpoint = useV2
  ? pulumi.interpolate`garage.${dataNs.metadata.name}.svc.cluster.local`
  : pulumi.interpolate`minio.${dataNs.metadata.name}.svc.cluster.local`;
const minioAccessKey: pulumi.Input<string> = useV2 ? garageAccessKey : "storehub";
const minioSecretKey = useV2 ? garageSecretKey : minioRootPassword;

// --- App Resources ---
const app = createAppResources({
  namespace: platformNs.metadata.name,
  dataNamespace: dataNs.metadata.name,
  apiImage, webImage, migrateImage,
  platformDomain,
  databaseUrl, redisUrl, jwtSecret,
  minioEndpoint, minioAccessKey, minioSecretKey, postgresHost,
  // Config-driven, not stack-name-driven, so new stacks (qa/dev/review) work by YAML alone.
  tlsSecretName: config.getBoolean("useWildcardTls") ? "wildcard-tls" : undefined,
  ghcrToken,
  nextPublicApiUrl: config.get("nextPublicApiUrl") ?? "",
  platformApiKey: config.requireSecret("platformApiKey"),
  defaultTenantSlug: config.get("defaultTenantSlug") ?? "",
  resendApiKey: config.getSecret("resendApiKey"),
  logLevel: config.get("logLevel") ?? "info",
  pointPollingInterval: config.get("pointPollingInterval") ?? "3000",
  pointMock: config.getBoolean("pointMock") ?? false,
  runSeed: config.getBoolean("runSeed") ?? false,
  ingressHost: config.get("ingressHost"),
  customDomains: config.getObject<{ host: string; tenantSlug: string }[]>("customDomains") ?? [],
  // Loyalty / Wallet (all optional; module degrades gracefully if unset).
  applePassTypeId: config.get("applePassTypeId"),
  appleTeamId: config.get("appleTeamId"),
  applePassCert: config.getSecret("applePassCert"),
  applePassKey: config.getSecret("applePassKey"),
  applePassCertPassword: config.getSecret("applePassCertPassword"),
  appleWwdrCert: config.getSecret("appleWwdrCert"),
  applePassOrgName: config.get("applePassOrgName"),
  googleWalletIssuerId: config.get("googleWalletIssuerId"),
  googleWalletSaJson: config.getSecret("googleWalletSaJson"),
  loyaltyWebServiceUrl: config.get("loyaltyWebServiceUrl"),
  loyaltyPushRateMax: config.get("loyaltyPushRateMax"),
  loyaltyPushRateMs: config.get("loyaltyPushRateMs"),
  containers: config.requireObject("containers") as any,
  hpa: config.requireObject("hpa") as any,
});

// --- Exports ---
export const apiServiceName = app.apiService.metadata.name;
export const webServiceName = app.webService.metadata.name;
export const platformNamespace = platformNs.metadata.name;
export const dataNamespace = dataNs.metadata.name;
export const activeDataBackend = dataBackend;
export const dataV2Services = [dataV2.postgresService.metadata.name, dataV2.garageService.metadata.name, dataV2.redisService.metadata.name];
