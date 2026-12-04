import {
  type Accessor,
  createEffect,
  createMemo,
  createResource,
  onCleanup,
} from "solid-js";
import {
  isInflightCapsule,
  loadWorkspaceCapsules,
} from "./inflight-installs.ts";
import { useRegisteredApps } from "./registered-apps.ts";

const INFLIGHT_POLL_INTERVAL_MS = 5000;

export function useAppsLauncher(spaceId: Accessor<string>) {
  const { apps, loading, error, fetchApps } = useRegisteredApps(spaceId);
  const [capsuleResource, { refetch }] = createResource(
    () => spaceId() ?? "",
    loadWorkspaceCapsules,
  );
  const capsules = () => capsuleResource() ?? [];
  const inflightCapsules = createMemo(() =>
    capsules().filter(isInflightCapsule),
  );

  // Refresh both lists while there are pending Capsule Runs.
  createEffect(() => {
    if (inflightCapsules().length === 0) return;
    const timer = setInterval(() => {
      void refetch();
      void fetchApps();
    }, INFLIGHT_POLL_INTERVAL_MS);
    onCleanup(() => clearInterval(timer));
  });

  // A Capsule with outputs can also appear in the in-flight section.
  const workspaceCapsules = createMemo(() =>
    capsules().filter(
      (capsule) => capsule.services.length > 0 || !isInflightCapsule(capsule),
    ),
  );

  return {
    apps,
    loading,
    error,
    retryApps: fetchApps,
    inflightCapsules,
    workspaceCapsules,
  };
}
