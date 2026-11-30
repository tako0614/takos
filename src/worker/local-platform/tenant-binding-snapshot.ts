/** Shape of a persisted tenant deployment binding projected by Miniflare. */
export interface WorkerBinding {
  type:
    | "plain_text"
    | "secret_text"
    | "d1"
    | "r2_bucket"
    | "kv_namespace"
    | "queue"
    | "analytics_engine"
    | "workflow"
    | "vectorize"
    | "service"
    | "durable_object_namespace";
  name: string;
  text?: string;
  database_id?: string;
  bucket_name?: string;
  namespace_id?: string;
  queue_name?: string;
  queue_backend?: "sqs" | "pubsub" | "redis" | "persistent";
  queue_url?: string;
  subscription_name?: string;
  backend_name?: string;
  delivery_delay?: number;
  dataset?: string;
  workflow_name?: string;
  class_name?: string;
  script_name?: string;
  index_name?: string;
  service?: string;
  environment?: string;
}
