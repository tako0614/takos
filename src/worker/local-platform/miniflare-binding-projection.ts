// Projects a decrypted tenant snapshot into Miniflare binding options.
// Cache identity, runtime startup, consumers, and disposal stay in the registry.
import { getEnv } from "@takos/worker-platform-utils/runtime-env";
import type { WorkerBinding } from "../application/services/wfp/index.ts";
import { resolveGoogleCloudProjectFromProcess } from "../platform/gcp-project.ts";
import {
  createAiServiceHandler,
  createAnalyticsServiceHandler,
  createQueueServiceHandler,
  createVectorizeServiceHandler,
  createWorkflowServiceHandler,
} from "./tenant-binding-rpc.ts";
import type { PolyfillBindingEntry } from "./tenant-binding-polyfills.ts";
import type {
  DeploymentRuntimeRecord,
  FetcherLike,
  LocalTenantWorkerRegistryOptions,
} from "./miniflare-bindings.ts";

type BackendQueueAdapter = {
  send(message: unknown, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(
    messages: Iterable<{ body: unknown; delaySeconds?: number }>,
  ): Promise<void>;
  receive?(): Promise<{ body: unknown; attempts?: number } | null>;
};

type BackendQueueTestHooks = {
  __TAKOS_TEST_BACKEND_QUEUE_ADAPTER__?: (
    binding: BackendQueueBinding,
  ) => Promise<BackendQueueAdapter | null> | BackendQueueAdapter | null;
};

function getBackendQueueTestHooks(): BackendQueueTestHooks {
  return globalThis as typeof globalThis & BackendQueueTestHooks;
}

type BackendQueueBinding = WorkerBinding & {
  type: "queue";
  queue_backend?: "sqs" | "pubsub" | "redis" | "persistent";
  queue_name?: string;
  queue_url?: string;
  subscription_name?: string;
};

async function createBackendQueueAdapter(
  binding: BackendQueueBinding,
): Promise<BackendQueueAdapter | null> {
  const queueAdapterOverride = getBackendQueueTestHooks()
    .__TAKOS_TEST_BACKEND_QUEUE_ADAPTER__;
  if (queueAdapterOverride) {
    return await queueAdapterOverride(binding);
  }

  switch (binding.queue_backend) {
    case "sqs": {
      if (!binding.queue_url) {
        throw new Error(
          `Message queue binding "${binding.name}" requires queue_url for SQS`,
        );
      }
      const { createSqsQueue } = await import("../adapters/sqs-queue.ts");
      return createSqsQueue({
        region: getEnv("AWS_REGION")?.trim() || "us-east-1",
        queueUrl: binding.queue_url,
        accessKeyId: getEnv("AWS_ACCESS_KEY_ID")?.trim(),
        secretAccessKey: getEnv("AWS_SECRET_ACCESS_KEY")?.trim(),
      });
    }
    case "pubsub": {
      const { createPubSubQueue } = await import("../adapters/pubsub-queue.ts");
      return createPubSubQueue({
        projectId: resolveGoogleCloudProjectFromProcess(),
        keyFilePath: getEnv("GOOGLE_APPLICATION_CREDENTIALS")?.trim(),
        topicName: binding.queue_name || binding.name,
        subscriptionName: binding.subscription_name,
      });
    }
    case "redis": {
      const redisUrl = getEnv("REDIS_URL")?.trim();
      if (!redisUrl) {
        throw new Error(
          `Message queue binding "${binding.name}" requires REDIS_URL for Redis-backed delivery`,
        );
      }
      const { createRedisQueue } = await import("./redis-bindings.ts");
      return createRedisQueue(redisUrl, binding.queue_name || binding.name);
    }
    case "persistent":
    default:
      return null;
  }
}

export async function projectMiniflareBindings({
  bindingsSnapshot,
  envVars,
  deployment,
  options,
  workerPersistRoot,
  resolveExternalFetcher,
  getRegistryFetcher,
}: {
  bindingsSnapshot: WorkerBinding[];
  envVars: Record<string, string>;
  deployment: DeploymentRuntimeRecord;
  options: LocalTenantWorkerRegistryOptions;
  workerPersistRoot: string | false;
  resolveExternalFetcher(name: string): FetcherLike;
  getRegistryFetcher(name: string): FetcherLike;
}) {
  const plainBindings: Record<string, string> = { ...envVars };
  const d1Databases: Record<string, string> = {};
  const kvNamespaces: Record<string, string> = {};
  const polyfillBindings: PolyfillBindingEntry[] = [];
  const r2Buckets: Record<string, string> = {};
  const queueProducers: Record<
    string,
    string | { queueName: string; deliveryDelay?: number }
  > = {};
  const durableObjects: Record<
    string,
    string | { className: string; scriptName?: string; useSQLite?: boolean }
  > = {};
  const serviceBindings: Record<
    string,
    string | ((request: Request) => Promise<Response>)
  > = {};
  const queueConsumers: Array<{
    bindingName: string;
    queueName: string;
    adapter: Awaited<ReturnType<typeof createBackendQueueAdapter>>;
  }> = [];
  // Bindings that own background timers/state and must be released when
  // the surrounding deployment runtime is disposed. Today this carries
  // the analytics-engine binding (which holds a setTimeout-driven flush
  // batch); other timer-owning bindings should register here as they
  // are added.
  const disposableBindings: Array<{ dispose(): void }> = [];

  for (const binding of bindingsSnapshot) {
    const bindingType = (binding as WorkerBinding & { type: string }).type;
    switch (bindingType) {
      case "plain_text":
      case "secret_text":
        plainBindings[binding.name] = binding.text ?? "";
        break;
      case "d1":
        if (binding.database_id) {
          d1Databases[binding.name] = binding.database_id;
        }
        break;
      case "kv_namespace":
        if (binding.namespace_id) {
          kvNamespaces[binding.name] = binding.namespace_id;
        }
        break;
      case "r2_bucket":
        if (binding.bucket_name) {
          r2Buckets[binding.name] = binding.bucket_name;
        }
        break;
      case "vectorize": {
        if (!options.pgPool) {
          throw new Error(
            `Vectorize binding "${binding.name}" requires PostgreSQL with pgvector. ` +
              "Set POSTGRES_URL and PGVECTOR_ENABLED=true.",
          );
        }
        const { createPgVectorStore } = await import(
          "../adapters/pgvector-store.ts"
        );
        const vectorStore = createPgVectorStore({
          pool: options.pgPool,
          tableName: `vector_${binding.index_name ?? binding.name}`.replace(
            /[^a-z0-9_]/gi,
            "_",
          ),
        });
        const rpcName = `__TAKOS_VECTORIZE_${binding.name}`;
        serviceBindings[rpcName] = createVectorizeServiceHandler(
          vectorStore,
        );
        polyfillBindings.push({
          name: binding.name,
          type: "vectorize",
          rpcBindingName: rpcName,
        });
        break;
      }
      case "queue": {
        const backendQueue = await createBackendQueueAdapter(
          binding as BackendQueueBinding,
        );
        if (backendQueue) {
          const queueRpcName = `__TAKOS_QUEUE_${binding.name}`;
          serviceBindings[queueRpcName] = createQueueServiceHandler(
            backendQueue,
          );
          polyfillBindings.push({
            name: binding.name,
            type: "queue",
            rpcBindingName: queueRpcName,
          });
          if (typeof backendQueue.receive === "function") {
            queueConsumers.push({
              bindingName: binding.name,
              queueName: binding.queue_name || binding.name,
              adapter: backendQueue,
            });
          }
          break;
        }
        queueProducers[binding.name] =
          typeof binding.delivery_delay === "number"
            ? {
              queueName: binding.queue_name || binding.name,
              deliveryDelay: binding.delivery_delay,
            }
            : (binding.queue_name || binding.name);
        break;
      }
      case "analytics_engine": {
        const { createAnalyticsEngineBinding } = await import(
          "../adapters/analytics-engine-binding.ts"
        );
        const analyticsBinding = createAnalyticsEngineBinding({
          dataset: binding.dataset ?? binding.name,
          otelEndpoint: options.otelEndpoint,
        });
        disposableBindings.push(analyticsBinding);
        const analyticsRpcName = `__TAKOS_ANALYTICS_${binding.name}`;
        serviceBindings[analyticsRpcName] = createAnalyticsServiceHandler(
          analyticsBinding,
        );
        polyfillBindings.push({
          name: binding.name,
          type: "analytics_engine",
          rpcBindingName: analyticsRpcName,
        });
        break;
      }
      case "workflow": {
        const { createWorkflowBinding } = await import(
          "../adapters/workflow-binding.ts"
        );
        const workflowBinding = createWorkflowBinding({
          db: options.db,
          serviceId: deployment.serviceId,
          workflowName: binding.workflow_name ?? binding.name,
        });
        const workflowRpcName = `__TAKOS_WORKFLOW_${binding.name}`;
        serviceBindings[workflowRpcName] = createWorkflowServiceHandler(
          workflowBinding,
        );
        polyfillBindings.push({
          name: binding.name,
          type: "workflow",
          rpcBindingName: workflowRpcName,
        });
        break;
      }
      case "durable_object_namespace":
        if (binding.class_name) {
          durableObjects[binding.name] = {
            className: binding.class_name,
            ...(binding.script_name
              ? { scriptName: binding.script_name }
              : {}),
            ...(workerPersistRoot ? { useSQLite: true } : {}),
          };
        }
        break;
      case "service": {
        const serviceName = binding.service || binding.name;
        serviceBindings[binding.name] = async (request: Request) => {
          const target = options.serviceTargets?.[serviceName]
            ? resolveExternalFetcher(serviceName)
            : getRegistryFetcher(serviceName);
          return target.fetch(request);
        };
        break;
      }
    }
  }

  // -- Inject AI binding if OPENAI_API_KEY is available --
  if (options.openAiApiKey) {
    const { createOpenAiAiBinding } = await import(
      "../adapters/openai-binding.ts"
    );
    const aiBinding = createOpenAiAiBinding({
      apiKey: options.openAiApiKey,
      baseUrl: options.openAiBaseUrl,
    });
    const aiRpcName = "__TAKOS_AI";
    serviceBindings[aiRpcName] = createAiServiceHandler(aiBinding);
    // Only add polyfill if not already declared as a binding
    // (AI is auto-injected, not explicitly declared like vectorize)
    polyfillBindings.push({
      name: "AI",
      type: "ai",
      rpcBindingName: aiRpcName,
    });
  }

  return {
    plainBindings,
    d1Databases,
    kvNamespaces,
    polyfillBindings,
    r2Buckets,
    queueProducers,
    durableObjects,
    serviceBindings,
    queueConsumers,
    disposableBindings,
  };
}
