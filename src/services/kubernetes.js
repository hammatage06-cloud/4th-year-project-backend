import * as k8s from "@kubernetes/client-node";
import { env } from "../config.js";

const kc = new k8s.KubeConfig();
kc.loadFromDefault();
const core = kc.makeApiClient(k8s.CoreV1Api);
const apps = kc.makeApiClient(k8s.AppsV1Api);
const networking = kc.makeApiClient(k8s.NetworkingV1Api);
const custom = kc.makeApiClient(k8s.CustomObjectsApi);

function responseBody(response) {
  return response?.body || response;
}

function namespaceFor(app) {
  return `dh-${app.name}`;
}

function errorCode(error) {
  return error?.code || error?.statusCode || error?.response?.statusCode || error?.body?.code;
}

async function ensureNamespace(app) {
  const name = namespaceFor(app);
  try {
    await core.createNamespace({
      metadata: {
        name,
        labels: {
          "app.kubernetes.io/managed-by": "deployhub",
          "app.kubernetes.io/name": app.name,
          "pod-security.kubernetes.io/enforce": "restricted",
          "pod-security.kubernetes.io/audit": "restricted",
          "pod-security.kubernetes.io/warn": "restricted",
        },
      },
      spec: { finalizers: ["kubernetes"] },
    });
  } catch (error) {
    if (errorCode(error) !== 409) throw error;
  }
  await Promise.all([
    core.createNamespacedResourceQuota(name, {
      metadata: { name: "deployhub-limits" },
      spec: {
        hard: {
          pods: app.profile === "medium" ? "10" : "5",
          services: "5",
          "requests.cpu": app.profile === "medium" ? "2" : "1",
          "requests.memory": app.profile === "medium" ? "2Gi" : "1Gi",
          "limits.cpu": app.profile === "medium" ? "4" : "2",
          "limits.memory": app.profile === "medium" ? "4Gi" : "2Gi",
        },
      },
    }).catch((error) => {
      if (errorCode(error) !== 409) throw error;
    }),
    core.createNamespacedLimitRange(name, {
      metadata: { name: "deployhub-defaults" },
      spec: {
        limits: [{
          type: "Container",
          default: { cpu: app.profile === "medium" ? "1" : "500m", memory: app.profile === "medium" ? "1Gi" : "512Mi" },
          defaultRequest: { cpu: "100m", memory: "128Mi" },
        }],
      },
    }).catch((error) => {
      if (errorCode(error) !== 409) throw error;
    }),
    env.APP_EGRESS_MODE === "restricted"
      ? networking.createNamespacedNetworkPolicy(name, {
          metadata: { name: "deployhub-isolation" },
          spec: {
            podSelector: { matchLabels: { "app.kubernetes.io/managed-by": "deployhub" } },
            policyTypes: ["Ingress", "Egress"],
            ingress: [{
              from: [{
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
                },
                podSelector: {
                  matchLabels: { "app.kubernetes.io/name": "traefik" },
                },
              }],
            }],
            egress: [{
              to: [{
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
                },
                podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
              }],
              ports: [
                { protocol: "UDP", port: 53 },
                { protocol: "TCP", port: 53 },
              ],
            }],
          },
        }).catch((error) => {
          if (errorCode(error) !== 409) throw error;
        })
      : Promise.resolve(),
  ]);
  return name;
}

function registrySecret(registry, username, password) {
  const auth = Buffer.from(`${username}:${password}`).toString("base64");
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "deployhub-registry" },
    type: "kubernetes.io/dockerconfigjson",
    data: {
      ".dockerconfigjson": Buffer.from(JSON.stringify({
        auths: { [registry]: { username, password, auth } },
      })).toString("base64"),
    },
  };
}

async function upsertSecret(namespace, name, body) {
  try {
    await core.createNamespacedSecret(namespace, body);
  } catch (error) {
    if (errorCode(error) !== 409) throw error;
    const existing = responseBody(await core.readNamespacedSecret(name, namespace));
    body.metadata.resourceVersion = existing.metadata.resourceVersion;
    await core.replaceNamespacedSecret(name, namespace, body);
  }
}

async function replaceExisting(body, existing) {
  const resource = responseBody(await existing());
  body.metadata.resourceVersion = resource.metadata?.resourceVersion;
  return resource;
}

async function applyDeployment(app, deployment, image, environment) {
  const namespace = await ensureNamespace(app);
  if (Object.keys(environment).length) {
    await upsertSecret(namespace, "app-environment", {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "app-environment" },
      type: "Opaque",
      stringData: environment,
    });
  }
  if (env.REGISTRY_USERNAME && env.REGISTRY_PASSWORD) {
    await upsertSecret(
      namespace,
      "deployhub-registry",
      registrySecret(env.IMAGE_REGISTRY, env.REGISTRY_USERNAME, env.REGISTRY_PASSWORD),
    );
  }
  const labels = {
    "app.kubernetes.io/managed-by": "deployhub",
    "app.kubernetes.io/name": app.name,
  };
  const container = {
    name: app.name,
    image,
    imagePullPolicy: "Always",
    ports: [{ name: "http", containerPort: app.port, protocol: "TCP" }],
    env: [
      { name: "PORT", value: String(app.port) },
      { name: "NODE_ENV", value: "production" },
    ],
    resources: app.profile === "medium"
      ? { requests: { cpu: "250m", memory: "256Mi" }, limits: { cpu: "1", memory: "1Gi" } }
      : { requests: { cpu: "100m", memory: "128Mi" }, limits: { cpu: "500m", memory: "512Mi" } },
    securityContext: {
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      runAsUser: 10001,
      runAsGroup: 10001,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    },
    readinessProbe: {
      tcpSocket: { port: "http" },
      initialDelaySeconds: 5,
      periodSeconds: 5,
      failureThreshold: 12,
    },
    livenessProbe: {
      tcpSocket: { port: "http" },
      initialDelaySeconds: 20,
      periodSeconds: 10,
    },
  };
  if (Object.keys(environment).length) {
    container.envFrom = [{ secretRef: { name: "app-environment" } }];
  }
  if (app.start_command) container.command = ["/bin/sh", "-lc", app.start_command];
  const deploymentBody = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: app.name, labels },
    spec: {
      replicas: 1,
      revisionHistoryLimit: 3,
      selector: { matchLabels: { "app.kubernetes.io/name": app.name } },
      template: {
        metadata: {
          labels,
          annotations: { "deployhub.io/deployment-id": deployment.id },
        },
        spec: {
          automountServiceAccountToken: false,
          imagePullSecrets: env.REGISTRY_USERNAME && env.REGISTRY_PASSWORD
            ? [{ name: "deployhub-registry" }]
            : [],
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 10001,
            runAsGroup: 10001,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [container],
        },
      },
    },
  };
  try {
    await apps.createNamespacedDeployment(namespace, deploymentBody);
  } catch (error) {
    if (errorCode(error) !== 409) throw error;
    await replaceExisting(deploymentBody, () => apps.readNamespacedDeployment(app.name, namespace));
    await apps.replaceNamespacedDeployment(app.name, namespace, deploymentBody);
  }
  const serviceBody = {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: app.name, labels },
    spec: {
      type: "ClusterIP",
      selector: { "app.kubernetes.io/name": app.name },
      ports: [{ name: "http", port: 80, targetPort: "http", protocol: "TCP" }],
    },
  };
  try {
    await core.createNamespacedService(namespace, serviceBody);
  } catch (error) {
    if (errorCode(error) !== 409) throw error;
    await replaceExisting(serviceBody, () => core.readNamespacedService(app.name, namespace));
    await core.replaceNamespacedService(app.name, namespace, serviceBody);
  }
  const host = `${app.name}.${env.PUBLIC_BASE_DOMAIN}`;
  const ingressBody = {
    apiVersion: "networking.k8s.io/v1",
    kind: "Ingress",
    metadata: {
      name: app.name,
      labels,
      annotations: {
        "traefik.ingress.kubernetes.io/router.entrypoints":
          env.INGRESS_TLS_SECRET ? "websecure" : "web",
      },
    },
    spec: {
      ingressClassName: env.INGRESS_CLASS,
      rules: [{
        host,
        http: {
          paths: [{
            path: "/",
            pathType: "Prefix",
            backend: { service: { name: app.name, port: { number: 80 } } },
          }],
        },
      }],
      ...(env.INGRESS_TLS_SECRET
        ? { tls: [{ hosts: [host], secretName: env.INGRESS_TLS_SECRET }] }
        : {}),
    },
  };
  try {
    await networking.createNamespacedIngress(namespace, ingressBody);
  } catch (error) {
    if (errorCode(error) !== 409) throw error;
    await replaceExisting(ingressBody, () => networking.readNamespacedIngress(app.name, namespace));
    await networking.replaceNamespacedIngress(app.name, namespace, ingressBody);
  }
  return {
    namespace,
    url: `${env.INGRESS_TLS_SECRET ? "https" : "http"}://${host}`,
  };
}

async function waitForReady(namespace, name, timeoutMs, onHealthPending) {
  const deadline = Date.now() + timeoutMs;
  let first = true;
  while (Date.now() < deadline) {
    const response = await apps.readNamespacedDeployment(name, namespace);
    const deployment = responseBody(response);
    if (!first && onHealthPending) await onHealthPending();
    first = false;
    if ((deployment.status?.readyReplicas || 0) >= 1) return;
    if ((deployment.status?.conditions || []).some((condition) =>
      condition.type === "Progressing" && condition.status === "False",
    )) {
      throw new Error("Kubernetes reported that the application rollout failed.");
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("Application health check timed out.");
}

async function stopApplication(app) {
  const namespace = namespaceFor(app);
  const body = responseBody(await apps.readNamespacedDeployment(app.name, namespace));
  body.spec.replicas = 0;
  await apps.replaceNamespacedDeployment(app.name, namespace, body);
}

async function deleteApplication(app) {
  try {
    await core.deleteNamespace(namespaceFor(app));
  } catch (error) {
    if (errorCode(error) !== 404) throw error;
    return;
  }
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      await core.readNamespace(namespaceFor(app));
    } catch (error) {
      if (errorCode(error) === 404) return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("Kubernetes namespace removal timed out.");
}

async function getPods(app) {
  const namespace = namespaceFor(app);
  const response = responseBody(await core.listNamespacedPod(
    namespace,
    undefined,
    undefined,
    undefined,
    undefined,
    `app.kubernetes.io/name=${app.name}`,
  ));
  return (response.items || []).map((pod) => ({
    name: pod.metadata?.name,
    phase: pod.status?.phase || "Unknown",
    ready: (pod.status?.conditions || []).some((condition) =>
      condition.type === "Ready" && condition.status === "True",
    ),
    restarts: (pod.status?.containerStatuses || []).reduce((count, item) => count + item.restartCount, 0),
    reason: pod.status?.containerStatuses?.find((item) => item.state?.waiting?.reason)?.state?.waiting?.reason || null,
  }));
}

async function getPodLogs(app, limit = 200) {
  const namespace = namespaceFor(app);
  const response = responseBody(await core.listNamespacedPod(
    namespace,
    undefined,
    undefined,
    undefined,
    undefined,
    `app.kubernetes.io/name=${app.name}`,
  ));
  const pod = (response.items || []).find((item) => item.status?.phase === "Running");
  if (!pod) return "";
  const logs = await core.readNamespacedPodLog(
    pod.metadata.name,
    namespace,
    app.name,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    Math.min(limit, 1000),
    true,
  );
  return typeof logs === "string" ? logs : responseBody(logs);
}

function cpuMillicores(value) {
  if (!value) return 0;
  if (String(value).endsWith("n")) return Number.parseFloat(value) / 1e6;
  if (String(value).endsWith("u")) return Number.parseFloat(value) / 1e3;
  if (String(value).endsWith("m")) return Number.parseFloat(value);
  return Number.parseFloat(value) * 1000;
}

function memoryMi(value) {
  const raw = String(value || "0");
  if (raw.endsWith("Ki")) return Number.parseFloat(raw) / 1024;
  if (raw.endsWith("Mi")) return Number.parseFloat(raw);
  if (raw.endsWith("Gi")) return Number.parseFloat(raw) * 1024;
  if (raw.endsWith("Ti")) return Number.parseFloat(raw) * 1024 * 1024;
  return Number.parseFloat(raw) / (1024 * 1024);
}

async function getMetrics(app) {
  const namespace = namespaceFor(app);
  const response = responseBody(await custom.listNamespacedCustomObject(
    "metrics.k8s.io",
    "v1beta1",
    namespace,
    "pods",
  ));
  return (response.items || []).map((item) => {
    const container = item.containers?.[0];
    return {
      name: item.metadata?.name,
      cpu: container?.usage?.cpu || "0m",
      memory: container?.usage?.memory || "0Mi",
    };
  });
}

async function clusterSummary() {
  const [nodesResponse, namespacesResponse, metricsResponse] = await Promise.all([
    core.listNode(),
    core.listNamespace(undefined, undefined, undefined, undefined, "app.kubernetes.io/managed-by=deployhub"),
    custom.listClusterCustomObject("metrics.k8s.io", "v1beta1", "nodes"),
  ]);
  const nodes = responseBody(nodesResponse).items || [];
  const metrics = responseBody(metricsResponse).items || [];
  const usage = metrics.map((metric) => {
    const node = nodes.find((item) => item.metadata?.name === metric.metadata?.name);
    const usedCpu = cpuMillicores(metric.usage?.cpu);
    const capacityCpu = cpuMillicores(node?.status?.capacity?.cpu);
    const usedMemory = memoryMi(metric.usage?.memory);
    const capacityMemory = memoryMi(node?.status?.capacity?.memory);
    return `${metric.metadata.name} ${Math.round(usedCpu)}m ${Math.round(100 * usedCpu / Math.max(capacityCpu, 1))}% ${Math.round(usedMemory)}Mi ${Math.round(100 * usedMemory / Math.max(capacityMemory, 1))}%`;
  }).join("\n");
  return {
    nodes: nodes.map((node) => ({
      name: node.metadata.name,
      ready: (node.status?.conditions || []).some((condition) =>
        condition.type === "Ready" && condition.status === "True",
      ),
      version: node.status?.nodeInfo?.kubeletVersion || "unknown",
    })),
    usage,
    managedNamespaces: (responseBody(namespacesResponse).items || []).length,
  };
}

export {
  applyDeployment,
  clusterSummary,
  deleteApplication,
  getMetrics,
  getPodLogs,
  getPods,
  namespaceFor,
  responseBody,
  stopApplication,
  waitForReady,
};
