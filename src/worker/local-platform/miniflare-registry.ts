import { deleteEnv, envObject, getEnv, setEnv } from "@takos/worker-platform-utils/runtime-env";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import type { WorkerBinding } from "./tenant-binding-snapshot.ts";
import { CF_COMPATIBILITY_DATE } from "../shared/constants/app.ts";
import { createForwardingFetcher } from "../platform-utils/service-forwarding.ts";
import type {
  TenantWorkerFetcher,
  TenantWorkerQueueMessage,
  TenantWorkerQueueResult,
  TenantWorkerRuntimeRegistry,
  TenantWorkerScheduledOptions,
  TenantWorkerScheduledResult,
  TenantWorkflowInvocation,
  TenantWorkflowInvocationResult,
} from "./tenant-worker-runtime.ts";
import { generateWrapperScript } from "./tenant-binding-polyfills.ts";
import { projectMiniflareBindings } from "./miniflare-binding-projection.ts";
import {
  createMissingBindingFetcher,
  decryptBindingsSnapshot,
  decryptEnvVarSnapshot,
  type FetcherLike,
  loadBundleContent,
  type LocalTenantWorkerRegistryOptions,
  normalizeFetcherInput,
  parseRuntimeConfig,
  resolveDeploymentRuntime,
  resolveRoot,
  sanitizeWorkerRef,
} from "./miniflare-bindings.ts";

type MiniflareInstance = {
  ready: Promise<void>;
  getWorker(): Promise<unknown>;
  dispose(): Promise<void>;
};

type MiniflareModule = {
  Miniflare: new (options: unknown) => MiniflareInstance;
};

function isMiniflareModule(value: unknown): value is MiniflareModule {
  return typeof value === "object" && value !== null &&
    typeof Reflect.get(value, "Miniflare") === "function";
}

function isTenantWorkerFetcher(value: unknown): value is TenantWorkerFetcher {
  return typeof value === "object" && value !== null &&
    typeof Reflect.get(value, "fetch") === "function" &&
    typeof Reflect.get(value, "scheduled") === "function" &&
    typeof Reflect.get(value, "queue") === "function";
}

type LocalPlatformTestHooks = {
  __TAKOS_TEST_MINIFLARE__?: MiniflareModule;
};

type ResolvedTenantWorker = {
  fetcher: TenantWorkerFetcher;
  runtime: MiniflareInstance;
  dispose(): Promise<void>;
};

function getLocalPlatformTestHooks(): LocalPlatformTestHooks {
  return globalThis as typeof globalThis & LocalPlatformTestHooks;
}

function resolveMiniflareHost(): string {
  const explicit = getEnv("TAKOS_MINIFLARE_HOST")?.trim();
  if (explicit) {
    return explicit;
  }
  return "0.0.0.0";
}

function resolveMiniflarePort(): number | undefined {
  const parsed = Number.parseInt(
    getEnv("TAKOS_MINIFLARE_PORT")?.trim() ?? "",
    10,
  );
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return undefined;
}

function resolveWorkflowBindingName(
  bindingsSnapshot: WorkerBinding[],
  exportName: string,
): string {
  const workflowBinding = bindingsSnapshot.find((binding) => {
    const candidate = binding as WorkerBinding & {
      type?: string;
      name?: string;
      workflow_name?: string;
      class_name?: string;
    };
    if (candidate.type !== "workflow") return false;
    return (
      candidate.class_name === exportName ||
      candidate.workflow_name === exportName ||
      candidate.name === exportName
    );
  });

  if (!workflowBinding) {
    return exportName;
  }

  const candidate = workflowBinding as WorkerBinding & {
    workflow_name?: string;
    name?: string;
  };
  return candidate.workflow_name ?? candidate.name ?? exportName;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function createLocalTenantRuntimeRegistry(
  options: LocalTenantWorkerRegistryOptions,
): Promise<{
  get(
    name: string,
    registryOptions?: { deploymentId?: string },
  ): TenantWorkerFetcher;
  dispatchScheduled(
    name: string,
    scheduledOptions?: TenantWorkerScheduledOptions,
    registryOptions?: { deploymentId?: string },
  ): Promise<TenantWorkerScheduledResult>;
  dispatchQueue(
    name: string,
    queueName: string,
    messages: TenantWorkerQueueMessage[],
    registryOptions?: { deploymentId?: string },
  ): Promise<TenantWorkerQueueResult>;
  invokeWorkflow(
    name: string,
    invocation: TenantWorkflowInvocation,
    registryOptions?: { deploymentId?: string },
  ): Promise<TenantWorkflowInvocationResult>;
  dispose(): Promise<void>;
}> {
  const miniflareModule =
    getLocalPlatformTestHooks().__TAKOS_TEST_MINIFLARE__ ??
      await import("miniflare");
  if (!isMiniflareModule(miniflareModule)) {
    throw new Error("Loaded miniflare module does not export Miniflare");
  }
  const { Miniflare } = miniflareModule;
  const bundleCacheRoot = resolveRoot(options.bundleCacheRoot, "bundles");
  const deploymentRuntimeCache = new Map<
    string,
    Promise<ResolvedTenantWorker>
  >();

  const resolveExternalFetcher = (name: string): FetcherLike => {
    const target = options.serviceTargets?.[name];
    if (target) {
      return createForwardingFetcher(target);
    }
    return createMissingBindingFetcher("service", name);
  };

  const registry: TenantWorkerRuntimeRegistry = {
    get(
      name: string,
      registryOptions?: { deploymentId?: string },
    ): TenantWorkerFetcher {
      const lazyFetcher: TenantWorkerFetcher = {
        async fetch(
          input: RequestInfo | URL,
          init?: RequestInit,
        ): Promise<Response> {
          const resolved = await getOrCreateWorker(name, registryOptions);
          const [normalizedInput, normalizedInit] = normalizeFetcherInput(
            input,
            init,
          );
          return resolved.fetcher.fetch(
            new Request(normalizedInput, normalizedInit),
          );
        },
        async scheduled(
          scheduledOptions?: TenantWorkerScheduledOptions,
        ): Promise<TenantWorkerScheduledResult> {
          return registry.dispatchScheduled(
            name,
            scheduledOptions,
            registryOptions,
          );
        },
        async queue(
          queueName: string,
          messages: TenantWorkerQueueMessage[],
        ): Promise<TenantWorkerQueueResult> {
          return registry.dispatchQueue(
            name,
            queueName,
            messages,
            registryOptions,
          );
        },
      };
      return lazyFetcher;
    },
    async dispatchScheduled(
      name: string,
      scheduledOptions?: TenantWorkerScheduledOptions,
      registryOptions?: { deploymentId?: string },
    ): Promise<TenantWorkerScheduledResult> {
      const resolved = await getOrCreateWorker(name, registryOptions);
      if (typeof resolved.fetcher.scheduled !== "function") {
        throw new Error(
          `Local tenant runtime does not expose scheduled() for ${name}`,
        );
      }
      return resolved.fetcher.scheduled(scheduledOptions);
    },
    async dispatchQueue(
      name: string,
      queueName: string,
      messages: TenantWorkerQueueMessage[],
      registryOptions?: { deploymentId?: string },
    ): Promise<TenantWorkerQueueResult> {
      const resolved = await getOrCreateWorker(name, registryOptions);
      if (typeof resolved.fetcher.queue !== "function") {
        throw new Error(
          `Local tenant runtime does not expose queue() for ${name}`,
        );
      }
      return resolved.fetcher.queue(queueName, messages);
    },
    async invokeWorkflow(
      name: string,
      invocation: TenantWorkflowInvocation,
      registryOptions?: { deploymentId?: string },
    ): Promise<TenantWorkflowInvocationResult> {
      const deployment = await resolveDeploymentRuntime(
        options.db,
        name,
        registryOptions,
      );
      if (!deployment) {
        throw new Error(
          `Service not found: ${name}${
            registryOptions?.deploymentId
              ? ` (${registryOptions.deploymentId})`
              : ""
          }`,
        );
      }

      const bindingsSnapshot = await decryptBindingsSnapshot(
        deployment,
        options.encryptionKey,
      );
      const workflowName = resolveWorkflowBindingName(
        bindingsSnapshot,
        invocation.exportName,
      );
      const { createWorkflowBinding } = await import(
        "../adapters/workflow-binding.ts"
      );
      const workflowBinding = createWorkflowBinding({
        db: options.db,
        serviceId: deployment.serviceId,
        workflowName,
      });
      const instance = await workflowBinding.create({
        params: invocation.payload,
      });
      const status = await instance.status();

      return {
        id: instance.id,
        workflowName,
        status: status.status,
        serviceId: deployment.serviceId,
        exportName: invocation.exportName,
      };
    },
    async dispose(): Promise<void> {
      const resolved = await Promise.allSettled(
        deploymentRuntimeCache.values(),
      );
      await Promise.all(resolved.map(async (result) => {
        if (result.status === "fulfilled") {
          await result.value.dispose();
        }
      }));
      deploymentRuntimeCache.clear();
    },
  };

  async function getOrCreateWorker(
    workerRef: string,
    registryOptions?: { deploymentId?: string },
  ): Promise<ResolvedTenantWorker> {
    const deployment = await resolveDeploymentRuntime(
      options.db,
      workerRef,
      registryOptions,
    );
    if (!deployment) {
      throw new Error(
        `Service not found: ${workerRef}${
          registryOptions?.deploymentId
            ? ` (${registryOptions.deploymentId})`
            : ""
        }`,
      );
    }

    const cacheKey = deployment.id;
    const cached = deploymentRuntimeCache.get(cacheKey);
    if (cached) return cached;

    const created = (async () => {
      if (!options.workerBundles) {
        throw new Error(
          "WORKER_BUNDLES is not configured for local tenant runtime",
        );
      }

      const [bindingsSnapshot, envVars] = await Promise.all([
        decryptBindingsSnapshot(deployment, options.encryptionKey),
        decryptEnvVarSnapshot(deployment, options.encryptionKey),
      ]);

      const runtimeConfig = parseRuntimeConfig(
        deployment.runtimeConfigSnapshotJson,
      );
      const preparedBundle = await loadBundleContent(
        options.workerBundles,
        deployment,
        bundleCacheRoot,
      );
      const workerPersistRoot = options.persistRoot
        ? path.join(
          resolveRoot(options.persistRoot, "state"),
          sanitizeWorkerRef(deployment.artifactRef),
        )
        : false;

      // The registry owns these resources from the moment projection creates
      // them, including when projection or Miniflare startup rejects.
      const disposableBindings: Array<{ dispose(): void }> = [];
      const disposeProjectedBindings = (): void => {
        for (const entry of disposableBindings) {
          try {
            entry.dispose();
          } catch {
            // Best-effort: a misbehaving dispose() must not block teardown.
          }
        }
      };
      let mf: MiniflareInstance | undefined;
      try {
        const {
          plainBindings,
          d1Databases,
          kvNamespaces,
          polyfillBindings,
          r2Buckets,
          queueProducers,
          durableObjects,
          serviceBindings,
          queueConsumers,
        } = await projectMiniflareBindings({
          bindingsSnapshot,
          envVars,
          deployment,
          options,
          workerPersistRoot,
          disposableBindings,
          resolveExternalFetcher,
          getRegistryFetcher: (serviceName) => registry.get(serviceName),
        });

        // -- Generate wrapper script if polyfill bindings are needed --
        const wrapperSource = generateWrapperScript({
          bindings: polyfillBindings,
        });

        let entryScript = preparedBundle.bundleContent;
        let entryScriptPath = "bundle.mjs";

        if (wrapperSource) {
          // Write wrapper alongside bundle
          await writeFile(
            path.join(preparedBundle.workerDir, "__takos_entry.mjs"),
            wrapperSource,
            "utf-8",
          );
          entryScript = wrapperSource;
          entryScriptPath = "__takos_entry.mjs";
        }

        mf = new Miniflare({
          name: deployment.artifactRef,
          rootPath: preparedBundle.workerDir,
          modules: true,
          modulesRoot: preparedBundle.workerDir,
          script: entryScript,
          scriptPath: entryScriptPath,
          compatibilityDate: runtimeConfig.compatibility_date ??
            CF_COMPATIBILITY_DATE,
          compatibilityFlags: runtimeConfig.compatibility_flags ?? [],
          bindings: plainBindings,
          d1Databases,
          kvNamespaces,
          r2Buckets,
          queueProducers,
          durableObjects,
          serviceBindings,
          cachePersist: false,
          durableObjectsPersist: workerPersistRoot
            ? path.join(workerPersistRoot, "durable-objects")
            : false,
          kvPersist: workerPersistRoot
            ? path.join(workerPersistRoot, "kv")
            : false,
          r2Persist: workerPersistRoot
            ? path.join(workerPersistRoot, "r2")
            : false,
          d1Persist: workerPersistRoot
            ? path.join(workerPersistRoot, "d1")
            : false,
          host: resolveMiniflareHost(),
          ...(resolveMiniflarePort() === undefined
            ? {}
            : { port: resolveMiniflarePort() }),
        });
        await mf.ready;
        const fetcher = await mf.getWorker();
        if (!isTenantWorkerFetcher(fetcher)) {
          throw new Error(
            `Miniflare worker ${deployment.serviceId} does not expose the expected runtime handlers`,
          );
        }
        const runtime = mf;
        let disposed = false;
        const consumerLoops = queueConsumers.map(({ queueName, adapter }) =>
          (async () => {
            while (!disposed) {
              try {
                if (typeof adapter?.receive !== "function") {
                  return;
                }
                const record = await adapter.receive();
                if (!record) {
                  await sleep(250);
                  continue;
                }
                const result = await fetcher.queue(queueName, [{
                  id: crypto.randomUUID(),
                  timestamp: new Date(),
                  attempts: Math.max(1, record.attempts ?? 1),
                  body: record.body,
                }]);
                if (
                  result.retryBatch ||
                  (Array.isArray(result.retryMessages) &&
                    result.retryMessages.length > 0) ||
                  result.ackAll === false
                ) {
                  await adapter.send(record.body, { delaySeconds: 0 });
                }
              } catch {
                if (disposed) {
                  return;
                }
                await sleep(500);
              }
            }
          })()
        );

        return {
          fetcher,
          runtime,
          async dispose(): Promise<void> {
            disposed = true;
            await Promise.allSettled(consumerLoops);
            // Release timer-owning bindings before tearing down miniflare so
            // pending setTimeout flushes do not fire against a torn-down
            // closure.
            disposeProjectedBindings();
            await runtime.dispose();
          },
        };
      } catch (error) {
        disposeProjectedBindings();
        if (mf) {
          try {
            // Startup failure and cache eviction must not wait for teardown.
            void mf.dispose().catch(() => {
              // Best-effort: preserve the original startup error.
            });
          } catch {
            // A synchronous dispose() throw is also best-effort.
          }
        }
        throw error;
      }
    })();

    deploymentRuntimeCache.set(cacheKey, created);
    try {
      return await created;
    } catch (error) {
      deploymentRuntimeCache.delete(cacheKey);
      throw error;
    }
  }

  return registry;
}
