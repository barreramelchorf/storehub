import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";

export interface AppResourcesArgs {
  /** Replicas of the background worker (scheduled loyalty notices). Config `workerReplicas`, default 1. */
  workerReplicas?: number;
  namespace: pulumi.Input<string>;
  dataNamespace: pulumi.Input<string>;
  apiImage: string;
  webImage: string;
  migrateImage: string;
  platformDomain: string;
  databaseUrl: pulumi.Input<string>;
  redisUrl: pulumi.Input<string>;
  jwtSecret: pulumi.Input<string>;
  storageEndpoint: pulumi.Input<string>;
  storageAccessKey: pulumi.Input<string>;
  storageSecretKey: pulumi.Input<string>;
  tlsSecretName?: string; // wildcard TLS secret name (config-driven via useWildcardTls)
  ghcrToken: pulumi.Input<string>;
  nextPublicApiUrl?: string;
  /** Max ms the "Agregar a Wallet" button shows "Preparando…" (web WALLET_PENDING_MS). Unset = web default. */
  walletPendingMs?: number;
  /** Landing page WhatsApp number (web LANDING_WHATSAPP). Unset or empty = the page shows no WhatsApp button. */
  landingWhatsapp?: string;
  /** Slug of the landing demo store (API DEMO_TENANT_SLUG). */
  demoTenantSlug?: string;
  platformApiKey: pulumi.Input<string>;
  // worker is optional: falls back to the API's resources.
  containers: { api: { resources: any }; web: { resources: any }; migrate: { resources: any }; worker?: { resources: any } };
  hpa: {
    api: { minReplicas: number; maxReplicas: number; cpuTarget: number };
    web: { minReplicas: number; maxReplicas: number; cpuTarget: number };
  };
  defaultTenantSlug?: string;
  resendApiKey?: pulumi.Input<string>;
  logLevel?: string;
  pointPollingInterval?: string;
  pointMock?: boolean;
  runSeed?: boolean;
  ingressHost?: string;
  // `redirectFrom`: extra hosts (e.g. "www.xalli.top") that answer with a permanent redirect to `host`. One canonical host
  // per store: Apple Wallet passes, the refresh cookie and e-mail links all use `host`.
  customDomains?: { host: string; tenantSlug: string; redirectFrom?: string[] }[];
  // --- Loyalty / Wallet (optional; module degrades gracefully if unset) ---
  applePassTypeId?: string;
  appleTeamId?: string;
  applePassCert?: pulumi.Input<string>;
  applePassKey?: pulumi.Input<string>;
  applePassCertPassword?: pulumi.Input<string>;
  appleWwdrCert?: pulumi.Input<string>;
  applePassOrgName?: string;
  googleWalletIssuerId?: string;
  googleWalletSaJson?: pulumi.Input<string>;
  loyaltyWebServiceUrl?: string;
  loyaltyPushRateMax?: string;
  loyaltyPushRateMs?: string;
}

export function createAppResources(args: AppResourcesArgs) {
  // --- Image Pull Secret (ghcr.io) ---
  const ghcrSecret = new k8s.core.v1.Secret("ghcr-secret", {
    metadata: { namespace: args.namespace, name: "ghcr-secret" },
    type: "kubernetes.io/dockerconfigjson",
    stringData: {
      ".dockerconfigjson": pulumi.interpolate`{"auths":{"ghcr.io":{"username":"barreramelchorf","password":"${args.ghcrToken}"}}}`,
    },
  });

  // --- Secrets ---
  const appSecret = new k8s.core.v1.Secret("app-secrets", {
    metadata: { namespace: args.namespace },
    stringData: {
      DATABASE_URL: args.databaseUrl,
      REDIS_URL: args.redisUrl,
      JWT_SECRET: args.jwtSecret,
      STORAGE_ACCESS_KEY: args.storageAccessKey,
      STORAGE_SECRET_KEY: args.storageSecretKey,
      PLATFORM_API_KEY: args.platformApiKey,
      ...(args.resendApiKey && { RESEND_API_KEY: args.resendApiKey }),
      // Loyalty / Wallet secrets (optional). Multiline PEMs are fine in a Secret.
      ...(args.applePassCert && { APPLE_PASS_CERT: args.applePassCert }),
      ...(args.applePassKey && { APPLE_PASS_KEY: args.applePassKey }),
      ...(args.applePassCertPassword && { APPLE_PASS_CERT_PASSWORD: args.applePassCertPassword }),
      ...(args.appleWwdrCert && { APPLE_WWDR_CERT: args.appleWwdrCert }),
      ...(args.googleWalletSaJson && { GOOGLE_WALLET_SA_JSON: args.googleWalletSaJson }),
    },
  });

  // --- ConfigMap ---
  const appConfig = new k8s.core.v1.ConfigMap("app-config", {
    metadata: { namespace: args.namespace },
    data: {
      PLATFORM_DOMAIN: args.platformDomain,
      STORAGE_ENDPOINT: args.storageEndpoint,
      STORAGE_PORT: "9000",
      STORAGE_BUCKET: "storehub",
      STORAGE_USE_SSL: "false",
      LOG_LEVEL: args.logLevel ?? "info",
      POINT_POLLING_INTERVAL: args.pointPollingInterval ?? "3000",
      // Point terminal simulator — controlled per-stack via config (pointMock)
      POINT_MOCK: args.pointMock ? "true" : "false",
      DEFAULT_TENANT_SLUG: args.defaultTenantSlug ?? "",
      DEMO_TENANT_SLUG: args.demoTenantSlug ?? "demo-storehub",
      PORT: "3001",
      // Loyalty / Wallet non-secret config (IDs, names, tuning). Empty string
      // when unset → config.ts treats empty as "not configured" and degrades.
      APPLE_PASS_TYPE_ID: args.applePassTypeId ?? "",
      APPLE_TEAM_ID: args.appleTeamId ?? "",
      APPLE_PASS_ORG_NAME: args.applePassOrgName ?? "StoreHub",
      GOOGLE_WALLET_ISSUER_ID: args.googleWalletIssuerId ?? "",
      LOYALTY_WEB_SERVICE_URL: args.loyaltyWebServiceUrl ?? "",
      LOYALTY_PUSH_RATE_MAX: args.loyaltyPushRateMax ?? "10",
      LOYALTY_PUSH_RATE_MS: args.loyaltyPushRateMs ?? "1000",
    },
  });

  const envFrom = [
    { secretRef: { name: appSecret.metadata.name } },
    { configMapRef: { name: appConfig.metadata.name } },
  ];

  // --- Migration Job ---
  const migrateJob = new k8s.batch.v1.Job("db-migrate", {
    metadata: { namespace: args.namespace },
    spec: {
      backoffLimit: 5,
      template: {
        spec: {
          restartPolicy: "OnFailure",
          initContainers: [{
            name: "wait-for-postgres",
            image: "busybox:1.36",
            command: ["sh", "-c", pulumi.interpolate`until nc -z postgres-v2.${args.dataNamespace}.svc.cluster.local 5432; do echo 'waiting for postgres...'; sleep 3; done`],
          }],
          containers: [{
            name: "migrate",
            image: args.migrateImage,
            imagePullPolicy: "Always",
            envFrom,
            env: [{ name: "RUN_SEED", value: args.runSeed ? "true" : "false" }],
          }],
          imagePullSecrets: [{ name: "ghcr-secret" }],
        },
      },
    },
  });

  // --- API Deployment ---
  const apiLabels = { app: "storehub-api" };
  const apiDeployment = new k8s.apps.v1.Deployment("api", {
    metadata: { namespace: args.namespace },
    spec: {
      // Never fewer Ready pods than wanted during a rollout: start the new one first.
      strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      selector: { matchLabels: apiLabels },
      template: {
        metadata: { labels: apiLabels },
        spec: {
          serviceAccountName: "storehub-api",
          terminationGracePeriodSeconds: 40, // preStop 10 s + up to 30 s to finish requests
          containers: [{
            name: "api",
            image: args.apiImage,
            imagePullPolicy: "Always",
            ports: [{ containerPort: 3001 }],
            envFrom,
            // startupProbe gates the other probes until the server answers; then readiness checks often
            // so a new pod gets traffic as soon as it is ready (not on a fixed delay).
            startupProbe: { httpGet: { path: "/health", port: 3001 }, periodSeconds: 2, timeoutSeconds: 3, failureThreshold: 30 },
            livenessProbe: { httpGet: { path: "/health", port: 3001 }, periodSeconds: 30, timeoutSeconds: 3 },
            readinessProbe: { httpGet: { path: "/health", port: 3001 }, periodSeconds: 5, timeoutSeconds: 3 },
            // On shutdown, keep serving ~10 s so Traefik stops routing here before the process exits.
            // Without it, requests already sent to a terminating pod got 502/504 on every rollout.
            lifecycle: { preStop: { exec: { command: ["sleep", "10"] } } },
            resources: args.containers.api.resources,
          }],
          imagePullSecrets: [{ name: "ghcr-secret" }],
        },
      },
    },
  }, { dependsOn: [migrateJob] });

  // --- Worker (background and scheduled jobs: loyalty notices) ---
  // Same image and settings as the API, another entrypoint; no port, no Service, no HPA.
  const workerLabels = { app: "storehub-worker" };
  new k8s.apps.v1.Deployment("worker", {
    metadata: { namespace: args.namespace },
    spec: {
      replicas: args.workerReplicas ?? 1,
      selector: { matchLabels: workerLabels },
      template: {
        metadata: { labels: workerLabels },
        spec: {
          containers: [{
            name: "worker",
            image: args.apiImage,
            imagePullPolicy: "Always",
            command: ["node", "--enable-source-maps", "apps/api/dist/worker.js"],
            envFrom,
            resources: args.containers.worker?.resources ?? args.containers.api.resources,
          }],
          imagePullSecrets: [{ name: "ghcr-secret" }],
        },
      },
    },
  }, { dependsOn: [migrateJob] });

  const apiService = new k8s.core.v1.Service("api-svc", {
    metadata: { namespace: args.namespace },
    spec: {
      type: "ClusterIP",
      selector: apiLabels,
      ports: [{ port: 3001, targetPort: 3001 }],
    },
  });

  // --- Web Deployment ---
  const webLabels = { app: "storehub-web" };
  const webDeployment = new k8s.apps.v1.Deployment("web", {
    metadata: { namespace: args.namespace },
    spec: {
      strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      selector: { matchLabels: webLabels },
      template: {
        metadata: { labels: webLabels },
        spec: {
          terminationGracePeriodSeconds: 40, // preStop 10 s + up to 30 s to finish requests
          containers: [{
            name: "web",
            image: args.webImage,
            imagePullPolicy: "Always",
            ports: [{ containerPort: 3000 }],
            env: [
              { name: "API_URL", value: pulumi.interpolate`http://${apiService.metadata.name}:3001` },
              { name: "NEXT_PUBLIC_API_URL", value: args.nextPublicApiUrl ?? "" },
              // Read by the server at request time (not inlined at build), so each stack can set its own value.
              ...(args.walletPendingMs !== undefined ? [{ name: "WALLET_PENDING_MS", value: String(args.walletPendingMs) }] : []),
              ...(args.landingWhatsapp ? [{ name: "LANDING_WHATSAPP", value: args.landingWhatsapp }] : []),
              { name: "NEXT_PUBLIC_DOMAIN_MAP", value: (args.customDomains ?? []).map(cd => `${cd.host}=${cd.tenantSlug}`).join(',') },
              { name: "NEXT_PUBLIC_PLATFORM_HOST", value: args.ingressHost ?? `storehub.${args.platformDomain}` },
              { name: "HOSTNAME", value: "0.0.0.0" },
            ],
            // startupProbe renders a real page, not the trivial /api/health: the first renders after a start
            // are slow (seconds) while Node warms up, and that is what users hit. The panel login page renders
            // for any slug without calling the API (the landing "/" does call it and takes 3-5 s even warm).
            // Until it answers within 5 s the pod gets no traffic (up to 60 s; 2xx/3xx count as success).
            startupProbe: { httpGet: { path: "/t/startup-probe/admin/login", port: 3000 }, periodSeconds: 2, timeoutSeconds: 5, failureThreshold: 30 },
            livenessProbe: { httpGet: { path: "/api/health", port: 3000 }, periodSeconds: 30, timeoutSeconds: 3 },
            readinessProbe: { httpGet: { path: "/api/health", port: 3000 }, periodSeconds: 5, timeoutSeconds: 3 },
            // On shutdown, keep serving ~10 s so Traefik stops routing here before the process exits.
            // Without it, requests already sent to a terminating pod got 502/504 on every rollout.
            lifecycle: { preStop: { exec: { command: ["sleep", "10"] } } },
            resources: args.containers.web.resources,
          }],
          imagePullSecrets: [{ name: "ghcr-secret" }],
        },
      },
    },
  });

  const webService = new k8s.core.v1.Service("web-svc", {
    metadata: { namespace: args.namespace },
    spec: {
      type: "ClusterIP",
      selector: webLabels,
      ports: [{ port: 3000, targetPort: 3000 }],
    },
  });

  // --- Ingress (standard k8s, works with Traefik + cert-manager HTTP-01) ---
  const host = args.ingressHost ?? `storehub.${args.platformDomain}`;
  const ingress = new k8s.networking.v1.Ingress("ingress", {
    metadata: {
      namespace: args.namespace,
      annotations: {
        "kubernetes.io/ingress.class": "traefik",
        "cert-manager.io/cluster-issuer": "letsencrypt-prod",
      },
    },
    spec: {
      ingressClassName: "traefik",
      tls: [{
        hosts: [host],
        secretName: `storehub-tls-${pulumi.getStack()}`,
      }],
      rules: [{
        host,
        http: {
          paths: [
            {
              path: "/api",
              pathType: "Prefix",
              backend: { service: { name: apiService.metadata.name, port: { number: 3001 } } },
            },
            {
              path: "/",
              pathType: "Prefix",
              backend: { service: { name: webService.metadata.name, port: { number: 3000 } } },
            },
          ],
        },
      }],
    },
  });

  // --- ServiceAccount + RBAC for API to create Ingresses dynamically (custom domains) ---
  const sa = new k8s.core.v1.ServiceAccount("storehub-api", {
    metadata: { name: "storehub-api", namespace: args.namespace },
  });

  const role = new k8s.rbac.v1.Role("api-ingress-manager", {
    metadata: { namespace: args.namespace },
    rules: [{
      apiGroups: ["networking.k8s.io"],
      resources: ["ingresses"],
      verbs: ["get", "list", "create", "update", "delete"],
    }],
  });

  const roleBinding = new k8s.rbac.v1.RoleBinding("api-ingress-manager-binding", {
    metadata: { namespace: args.namespace },
    subjects: [{ kind: "ServiceAccount", name: sa.metadata.name, namespace: args.namespace }],
    roleRef: { kind: "Role", name: role.metadata.name, apiGroup: "rbac.authorization.k8s.io" },
  });

  // --- HPA for API ---
  const apiHpa = new k8s.autoscaling.v2.HorizontalPodAutoscaler("api-hpa", {
    metadata: { namespace: args.namespace },
    spec: {
      scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: apiDeployment.metadata.name },
      minReplicas: args.hpa.api.minReplicas,
      maxReplicas: args.hpa.api.maxReplicas,
      metrics: [{ type: "Resource", resource: { name: "cpu", target: { type: "Utilization", averageUtilization: args.hpa.api.cpuTarget } } }],
      // A new pod's start-up CPU (Next.js / Node loading) must not look like load: scale up only after
      // CPU stays above target for 3 minutes, one pod per minute; scale down one pod per minute after
      // 5 minutes below. Without this, every deploy scaled web to 4-6 replicas and each new pod's start
      // spike kept the average high (a loop). Real sustained load still scales.
      behavior: {
        scaleUp: { stabilizationWindowSeconds: 180, selectPolicy: "Max", policies: [{ type: "Pods", value: 1, periodSeconds: 60 }] },
        scaleDown: { stabilizationWindowSeconds: 300, selectPolicy: "Max", policies: [{ type: "Pods", value: 1, periodSeconds: 60 }] },
      },
    },
  });

  // --- HPA for Web ---
  const webHpa = new k8s.autoscaling.v2.HorizontalPodAutoscaler("web-hpa", {
    metadata: { namespace: args.namespace },
    spec: {
      scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: webDeployment.metadata.name },
      minReplicas: args.hpa.web.minReplicas,
      maxReplicas: args.hpa.web.maxReplicas,
      metrics: [{ type: "Resource", resource: { name: "cpu", target: { type: "Utilization", averageUtilization: args.hpa.web.cpuTarget } } }],
      // A new pod's start-up CPU (Next.js / Node loading) must not look like load: scale up only after
      // CPU stays above target for 3 minutes, one pod per minute; scale down one pod per minute after
      // 5 minutes below. Without this, every deploy scaled web to 4-6 replicas and each new pod's start
      // spike kept the average high (a loop). Real sustained load still scales.
      behavior: {
        scaleUp: { stabilizationWindowSeconds: 180, selectPolicy: "Max", policies: [{ type: "Pods", value: 1, periodSeconds: 60 }] },
        scaleDown: { stabilizationWindowSeconds: 300, selectPolicy: "Max", policies: [{ type: "Pods", value: 1, periodSeconds: 60 }] },
      },
    },
  });

  // --- PodDisruptionBudgets (only where there is more than one replica) ---
  // Voluntary evictions (node drain, k3s upgrade) take at most one API/web pod at a time. Rollouts are
  // covered by the Deployment strategy above, not by the PDB. On a single-replica stack a PDB would only
  // block drains without protecting anything, so it is skipped there.
  for (const [name, labels, hpa] of [["api", apiLabels, args.hpa.api], ["web", webLabels, args.hpa.web]] as const) {
    if (hpa.minReplicas < 2) continue
    new k8s.policy.v1.PodDisruptionBudget(`${name}-pdb`, {
      metadata: { namespace: args.namespace },
      spec: { maxUnavailable: 1, selector: { matchLabels: labels } },
    });
  }

  // --- Custom Domain Ingresses ---
  const customDomainIngresses = (args.customDomains ?? []).map((cd) => {
    return new k8s.networking.v1.Ingress(`ingress-${cd.host.replace(/\./g, '-')}`, {
      metadata: {
        namespace: args.namespace,
        annotations: {
          "kubernetes.io/ingress.class": "traefik",
          "cert-manager.io/cluster-issuer": "letsencrypt-prod",
        },
      },
      spec: {
        ingressClassName: "traefik",
        tls: [{
          hosts: [cd.host],
          secretName: `tls-${cd.host.replace(/\./g, '-')}`,
        }],
        rules: [{
          host: cd.host,
          http: {
            paths: [
              {
                path: "/api",
                pathType: "Prefix",
                backend: { service: { name: apiService.metadata.name, port: { number: 3001 } } },
              },
              {
                path: "/",
                pathType: "Prefix",
                backend: { service: { name: webService.metadata.name, port: { number: 3000 } } },
              },
            ],
          },
        }],
      },
    });
  });

  // --- Redirect-only hosts (www → canonical custom domain) ---
  // Each alias gets its own TLS certificate (cert-manager, HTTP-01: the ACME solver path is more specific than "/", so
  // Traefik routes it before the redirect) and a Traefik RedirectRegex middleware: 308 to https://<host> keeping path and
  // query. The backend is never reached; it is set only because an Ingress rule needs one.
  const customDomainRedirects = (args.customDomains ?? []).flatMap((cd) => (cd.redirectFrom ?? []).map((alias) => {
    const id = alias.replace(/\./g, '-')
    const mwName = `redirect-${id}`
    const escaped = alias.replace(/\./g, '\\.')
    const middleware = new k8s.apiextensions.CustomResource(`mw-${id}`, {
      apiVersion: "traefik.io/v1alpha1",
      kind: "Middleware",
      metadata: { namespace: args.namespace, name: mwName },
      spec: { redirectRegex: { regex: `^https?://${escaped}(.*)`, replacement: `https://${cd.host}\${1}`, permanent: true } },
    })
    const aliasIngress = new k8s.networking.v1.Ingress(`ingress-${id}`, {
      metadata: {
        namespace: args.namespace,
        annotations: {
          "kubernetes.io/ingress.class": "traefik",
          "cert-manager.io/cluster-issuer": "letsencrypt-prod",
          "traefik.ingress.kubernetes.io/router.middlewares": pulumi.interpolate`${args.namespace}-${mwName}@kubernetescrd`,
        },
      },
      spec: {
        ingressClassName: "traefik",
        tls: [{ hosts: [alias], secretName: `tls-${id}` }],
        rules: [{
          host: alias,
          http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: webService.metadata.name, port: { number: 3000 } } } }] },
        }],
      },
    }, { dependsOn: [middleware] })
    return { middleware, aliasIngress }
  }));

  return { apiDeployment, apiService, webDeployment, webService, ingress, migrateJob, apiHpa, customDomainIngresses, customDomainRedirects };
}
