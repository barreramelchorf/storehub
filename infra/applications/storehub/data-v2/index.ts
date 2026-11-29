import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";

/**
 * Data services "v2" (replacement for the Bitnami charts, TECH_DEBT SEC-2):
 *  - postgres-v2: official postgres:17.12-bookworm (glibc, same text ordering as the Bitnami image;
 *    Alpine/musl orders text differently and would change ORDER BY results and index order).
 *  - garage:      dxflrs/garage (S3), single node, replaces MinIO (community edition archived).
 *  - redis-v2:    official redis:7.4.x (same major as today; nothing in the code uses it yet).
 *
 * They run NEXT TO the legacy services in the same data namespace. Which one the app uses is
 * decided by `storehub:dataBackend` (legacy | v2) in index.ts. Data is copied with
 * data-next/migrate-data.sh, which relies on the fixed names below (postgres-v2-0, garage, ...).
 *
 * PVCs come from volumeClaimTemplates with retention "Retain": deleting a StatefulSet (or
 * removing it from Pulumi) never deletes its data.
 */
export interface DataV2Args {
  namespace: pulumi.Input<string>;
  postgresPassword: pulumi.Input<string>;
  redisPassword: pulumi.Input<string>;
  garageRpcSecret: pulumi.Input<string>;   // 64 hex chars
  garageAdminToken: pulumi.Input<string>;
  garageAccessKey: pulumi.Input<string>;   // "GK" + 24 hex chars
  garageSecretKey: pulumi.Input<string>;   // 64 hex chars
}

export const DATA_V2_IMAGES = {
  postgres: "docker.io/library/postgres:17.12-bookworm",
  garage: "docker.io/dxflrs/garage:v2.5.0",
  redis: "docker.io/library/redis:7.4.12-bookworm",
};

export const GARAGE_BUCKET = "storehub";

const retain = { whenDeleted: "Retain", whenScaled: "Retain" };
const dropAll = { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } };

function pvc(name: string, size: string) {
  return {
    metadata: { name },
    spec: { accessModes: ["ReadWriteOnce"], storageClassName: "local-path", resources: { requests: { storage: size } } },
  };
}

function service(name: string, ns: pulumi.Input<string>, port: number, targetPort: number) {
  return new k8s.core.v1.Service(name, {
    metadata: { name, namespace: ns, labels: { app: name } },
    spec: { selector: { app: name }, ports: [{ name: "main", port, targetPort }] },
  });
}

export function createDataV2(args: DataV2Args) {
  const ns = args.namespace;

  // --- Postgres (official) -------------------------------------------------------------
  const pgSecret = new k8s.core.v1.Secret("postgres-v2", {
    metadata: { name: "postgres-v2", namespace: ns },
    stringData: { POSTGRES_PASSWORD: args.postgresPassword },
  });

  const postgres = new k8s.apps.v1.StatefulSet("postgres-v2", {
    metadata: { name: "postgres-v2", namespace: ns, labels: { app: "postgres-v2" } },
    spec: {
      serviceName: "postgres-v2",
      replicas: 1,
      persistentVolumeClaimRetentionPolicy: retain,
      selector: { matchLabels: { app: "postgres-v2" } },
      template: {
        metadata: { labels: { app: "postgres-v2" } },
        spec: {
          securityContext: { runAsUser: 999, runAsGroup: 999, fsGroup: 999, runAsNonRoot: true },
          containers: [{
            name: "postgres",
            image: DATA_V2_IMAGES.postgres,
            env: [
              { name: "POSTGRES_DB", value: "storehub" },
              { name: "PGDATA", value: "/var/lib/postgresql/data/pgdata" },
              { name: "POSTGRES_PASSWORD", valueFrom: { secretKeyRef: { name: pgSecret.metadata.name, key: "POSTGRES_PASSWORD" } } },
            ],
            ports: [{ containerPort: 5432, name: "postgres" }],
            readinessProbe: { exec: { command: ["pg_isready", "-U", "postgres", "-d", "storehub"] }, periodSeconds: 5 },
            livenessProbe: { exec: { command: ["pg_isready", "-U", "postgres"] }, periodSeconds: 20, initialDelaySeconds: 30 },
            resources: { requests: { memory: "256Mi", cpu: "100m" }, limits: { memory: "512Mi", cpu: "500m" } },
            securityContext: dropAll,
            volumeMounts: [{ name: "data", mountPath: "/var/lib/postgresql/data" }],
          }],
        },
      },
      volumeClaimTemplates: [pvc("data", "5Gi")],
    },
  });
  const postgresService = service("postgres-v2", ns, 5432, 5432);

  // --- Garage (S3) ---------------------------------------------------------------------
  const garageToml = pulumi.interpolate`metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "lmdb"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "${args.garageRpcSecret}"

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
root_domain = ".s3.garage.localhost"

[admin]
api_bind_addr = "[::]:3903"
admin_token = "${args.garageAdminToken}"
`;
  const garageSecret = new k8s.core.v1.Secret("garage", {
    metadata: { name: "garage", namespace: ns },
    stringData: {
      "garage.toml": garageToml,
      // Created on first boot by `--default-bucket` (Garage >= 2.3).
      GARAGE_DEFAULT_ACCESS_KEY: args.garageAccessKey,
      GARAGE_DEFAULT_SECRET_KEY: args.garageSecretKey,
      GARAGE_DEFAULT_BUCKET: GARAGE_BUCKET,
    },
  });

  const garage = new k8s.apps.v1.StatefulSet("garage", {
    metadata: { name: "garage", namespace: ns, labels: { app: "garage" } },
    spec: {
      serviceName: "garage",
      replicas: 1,
      persistentVolumeClaimRetentionPolicy: retain,
      selector: { matchLabels: { app: "garage" } },
      template: {
        metadata: {
          labels: { app: "garage" },
          // Restart Garage when its config changes.
          annotations: { "storehub/config-version": "1" },
        },
        spec: {
          securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, runAsNonRoot: true },
          containers: [{
            name: "garage",
            image: DATA_V2_IMAGES.garage,
            command: ["/garage", "server", "--single-node", "--default-bucket"],
            envFrom: [{ secretRef: { name: garageSecret.metadata.name } }],
            env: [{ name: "GARAGE_CONFIG_FILE", value: "/etc/garage/garage.toml" }],
            ports: [{ containerPort: 3900, name: "s3" }, { containerPort: 3903, name: "admin" }],
            readinessProbe: { tcpSocket: { port: 3900 }, periodSeconds: 5 },
            livenessProbe: { tcpSocket: { port: 3900 }, periodSeconds: 20, initialDelaySeconds: 20 },
            resources: { requests: { memory: "64Mi", cpu: "50m" }, limits: { memory: "512Mi", cpu: "500m" } },
            securityContext: { ...dropAll, readOnlyRootFilesystem: true },
            volumeMounts: [
              { name: "config", mountPath: "/etc/garage", readOnly: true },
              { name: "meta", mountPath: "/var/lib/garage/meta" },
              { name: "data", mountPath: "/var/lib/garage/data" },
            ],
          }],
          volumes: [{ name: "config", secret: { secretName: garageSecret.metadata.name, items: [{ key: "garage.toml", path: "garage.toml" }] } }],
        },
      },
      volumeClaimTemplates: [pvc("meta", "1Gi"), pvc("data", "5Gi")],
    },
  });
  // Port 9000 like MinIO, so the app only changes host and keys.
  const garageService = service("garage", ns, 9000, 3900);

  // --- Redis (official) ----------------------------------------------------------------
  const redisSecret = new k8s.core.v1.Secret("redis-v2", {
    metadata: { name: "redis-v2", namespace: ns },
    stringData: { REDIS_PASSWORD: args.redisPassword },
  });

  const redis = new k8s.apps.v1.StatefulSet("redis-v2", {
    metadata: { name: "redis-v2", namespace: ns, labels: { app: "redis-v2" } },
    spec: {
      serviceName: "redis-v2",
      replicas: 1,
      persistentVolumeClaimRetentionPolicy: retain,
      selector: { matchLabels: { app: "redis-v2" } },
      template: {
        metadata: { labels: { app: "redis-v2" } },
        spec: {
          securityContext: { runAsUser: 999, runAsGroup: 999, fsGroup: 999, runAsNonRoot: true },
          containers: [{
            name: "redis",
            image: DATA_V2_IMAGES.redis,
            // Password from the env var (never in the command line shown by `ps`).
            command: ["sh", "-c", 'exec redis-server --requirepass "$REDIS_PASSWORD" --appendonly yes --dir /data'],
            env: [{ name: "REDIS_PASSWORD", valueFrom: { secretKeyRef: { name: redisSecret.metadata.name, key: "REDIS_PASSWORD" } } }],
            ports: [{ containerPort: 6379, name: "redis" }],
            readinessProbe: { exec: { command: ["sh", "-c", 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping | grep -q PONG'] }, periodSeconds: 10 },
            livenessProbe: { tcpSocket: { port: 6379 }, periodSeconds: 20, initialDelaySeconds: 15 },
            resources: { requests: { memory: "32Mi", cpu: "20m" }, limits: { memory: "128Mi", cpu: "200m" } },
            securityContext: dropAll,
            volumeMounts: [{ name: "data", mountPath: "/data" }],
          }],
        },
      },
      volumeClaimTemplates: [pvc("data", "1Gi")],
    },
  });
  const redisService = service("redis-v2", ns, 6379, 6379);

  return { postgres, postgresService, garage, garageService, redis, redisService };
}

/** Connection settings for the app, per backend (legacy = Bitnami charts, v2 = this module). */
export type DataBackend = "legacy" | "v2";

export function parseDataBackend(value: string | undefined): DataBackend {
  const v = (value ?? "legacy").trim();
  if (v !== "legacy" && v !== "v2") throw new Error(`storehub:dataBackend must be "legacy" or "v2" (got "${value}")`);
  return v;
}
