import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { createAppResources } from "./kubernetes";
import { createDataV2 } from "./data-v2";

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
const jwtSecret = config.requireSecret("jwtSecret");
const ghcrToken = config.requireSecret("ghcrToken");

// --- Namespaces ---
const dataNs = new k8s.core.v1.Namespace("data", {
  metadata: { name: `storehub-data-${stack}` },
});

const platformNs = new k8s.core.v1.Namespace("platform", {
  metadata: { name: `storehub-${stack}` },
});

// --- Data services (official Postgres, Garage S3, official Redis) ---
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
const databaseUrl = pulumi.interpolate`postgres://postgres:${postgresV2Password}@postgres-v2.${dataNs.metadata.name}.svc.cluster.local:5432/storehub`;
const redisUrl = pulumi.interpolate`redis://:${redisV2Password}@redis-v2.${dataNs.metadata.name}.svc.cluster.local:6379`;
// The app talks plain S3 (STORAGE_* env); the server behind it is Garage.
const storageEndpoint = pulumi.interpolate`garage.${dataNs.metadata.name}.svc.cluster.local`;

// --- App Resources ---
const app = createAppResources({
  namespace: platformNs.metadata.name,
  dataNamespace: dataNs.metadata.name,
  apiImage, webImage, migrateImage,
  platformDomain,
  databaseUrl, redisUrl, jwtSecret,
  storageEndpoint, storageAccessKey: garageAccessKey, storageSecretKey: garageSecretKey,
  // Config-driven, not stack-name-driven, so new stacks (qa/dev/review) work by YAML alone.
  tlsSecretName: config.getBoolean("useWildcardTls") ? "wildcard-tls" : undefined,
  ghcrToken,
  nextPublicApiUrl: config.get("nextPublicApiUrl") ?? "",
  walletPendingMs: config.getNumber("walletPendingMs"),
  // Landing (.kiro/specs/landing.md): WhatsApp number shown on the page (unset = no button) and the demo store slug.
  landingWhatsapp: config.get("landingWhatsapp"),
  demoTenantSlug: config.get("demoTenantSlug") ?? "demo-storehub",
  platformApiKey: config.requireSecret("platformApiKey"),
  defaultTenantSlug: config.get("defaultTenantSlug") ?? "",
  resendApiKey: config.getSecret("resendApiKey"),
  logLevel: config.get("logLevel") ?? "info",
  pointPollingInterval: config.get("pointPollingInterval") ?? "3000",
  pointMock: config.getBoolean("pointMock") ?? false,
  runSeed: config.getBoolean("runSeed") ?? false,
  ingressHost: config.get("ingressHost"),
  customDomains: config.getObject<{ host: string; tenantSlug: string; redirectFrom?: string[] }[]>("customDomains") ?? [],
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
  workerReplicas: config.getNumber("workerReplicas") ?? 1,
  hpa: config.requireObject("hpa") as any,
});

// --- Exports ---
export const apiServiceName = app.apiService.metadata.name;
export const webServiceName = app.webService.metadata.name;
export const platformNamespace = platformNs.metadata.name;
export const dataNamespace = dataNs.metadata.name;
export const dataServices = [dataV2.postgresService.metadata.name, dataV2.garageService.metadata.name, dataV2.redisService.metadata.name];
