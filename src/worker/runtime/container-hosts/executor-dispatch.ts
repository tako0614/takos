export interface AgentExecutorDispatchPayload {
  runId: string;
  workerId: string;
  serviceId: string;
  model?: string;
  leaseVersion?: number;
  executorTier?: 1 | 2 | 3;
  executorContainerId?: string;
  /** Current Worker supports durable lease-fenced checkpoint + fatal fences. */
  checkpointProtocolVersion?: 1 | 2;
  /**
   * Public control-plane URL the executor calls for token-scoped run I/O.
   *
   * A native Takos container class can derive this from its Worker env. A
   * provider-managed ContainerService may run behind an external Durable
   * Object namespace, so the dispatch protocol carries the URL explicitly as
   * well. The container still receives a freshly minted per-run token from the
   * receiving container manager; no durable provider credential is carried in
   * this payload.
   */
  controlRpcBaseUrl?: string;
  /** Optional operator start-token forwarded only across the internal DO RPC. */
  startToken?: string;
}

export interface AgentExecutorControlConfig {
  controlRpcBaseUrl?: string;
  controlRpcToken: string;
  startToken?: string;
}

export interface AgentExecutorStartPayload
  extends AgentExecutorDispatchPayload, AgentExecutorControlConfig {}

export interface AgentExecutorDispatchResult {
  ok: boolean;
  status: number;
  body: string;
}

export const EXECUTOR_CONTAINER_RECEIPT_HEADER =
  "X-Takos-Executor-Container-Id";

export const EXECUTOR_CAPACITY_STATUS = 503;
export const EXECUTOR_POOL_CAPACITY_ERROR = "No executor capacity available";
export const EXECUTOR_SLOT_CAPACITY_ERROR = "At capacity";

const executorCapacityResponsePattern = new RegExp(
  [EXECUTOR_POOL_CAPACITY_ERROR, EXECUTOR_SLOT_CAPACITY_ERROR]
    .map((message) => message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|"),
  "iu",
);

/** Rust and older executor hosts send capacity as text inside the response body. */
export function isExecutorCapacityResponse(status: number, body: string): boolean {
  return status === EXECUTOR_CAPACITY_STATUS &&
    executorCapacityResponsePattern.test(body);
}

const EXECUTOR_CONTAINER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/**
 * Add the host-selected physical slot identity to an accepted internal
 * dispatch response. The response carries no proxy token or provider secret;
 * the queue owner persists this bounded value as a per-attempt receipt.
 */
export function withExecutorContainerReceipt(
  response: Response,
  executorContainerId: string,
): Response {
  if (!EXECUTOR_CONTAINER_ID.test(executorContainerId)) {
    throw new Error("executor container id is not a bounded host identity");
  }
  const headers = new Headers(response.headers);
  headers.set(EXECUTOR_CONTAINER_RECEIPT_HEADER, executorContainerId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export interface AgentExecutorDispatchTarget {
  startAndWaitForPorts(ports?: number | number[]): Promise<void>;
  fetch(request: Request): Promise<Response>;
}

export interface AgentExecutorDispatchStub {
  dispatchStart(
    body: AgentExecutorDispatchPayload,
  ): Promise<AgentExecutorDispatchResult>;
}

export function resolveAgentExecutorServiceId(
  body: AgentExecutorDispatchPayload,
): string | null {
  const serviceId = body.serviceId?.trim();
  const workerId = body.workerId?.trim();
  if (!serviceId || !workerId) return null;
  return serviceId;
}

export async function dispatchAgentExecutorStart(
  target: AgentExecutorDispatchTarget,
  body: AgentExecutorDispatchPayload,
  controlConfig: AgentExecutorControlConfig,
): Promise<AgentExecutorDispatchResult> {
  const serviceId = resolveAgentExecutorServiceId(body);
  if (!serviceId) {
    return {
      ok: false,
      status: 400,
      body: JSON.stringify({ error: "Missing serviceId or workerId" }),
    };
  }
  await target.startAndWaitForPorts(8080);

  const startPayload: AgentExecutorStartPayload = {
    ...body,
    serviceId,
    ...controlConfig,
    controlRpcBaseUrl:
      body.controlRpcBaseUrl ?? controlConfig.controlRpcBaseUrl,
    startToken: controlConfig.startToken ?? body.startToken,
    // Capability is minted by the Worker that owns the matching endpoints.
    // Its absence lets a new image remain available during Worker rollback.
    checkpointProtocolVersion: 2,
  };
  const headers = new Headers({ "Content-Type": "application/json" });
  const startToken = (controlConfig.startToken ?? body.startToken)?.trim();
  if (startToken) {
    headers.set("Authorization", `Bearer ${startToken}`);
  }

  const response = await target.fetch(
    new Request("https://executor/start", {
      method: "POST",
      headers,
      body: JSON.stringify(startPayload),
    }),
  );

  return {
    ok: response.ok,
    status: response.status,
    body: await response.text(),
  };
}

export async function forwardAgentExecutorDispatch(
  stub: AgentExecutorDispatchStub,
  body: AgentExecutorDispatchPayload,
): Promise<Response> {
  try {
    const result = await stub.dispatchStart(body);
    return new Response(result.body, { status: result.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({ error: `Failed to start container: ${message}` }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
}
