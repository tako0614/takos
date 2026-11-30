import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  type ParentComponent,
  type Setter,
  useContext,
} from "solid-js";
import { useBreakpoint } from "../hooks/useBreakpoint.ts";
import { useRouter } from "../hooks/useRouter.ts";
import { useAuth } from "../hooks/useAuth.tsx";
import { useI18n } from "./i18n.ts";
import {
  findSpaceByIdentifier,
  getPersonalSpace,
  getSpaceIdentifier,
} from "../lib/spaces.ts";
import type { RouteState, Space } from "../types/index.ts";

export const mobileNavDrawerId = "mobile-navigation-drawer";

interface NavigationContextValue {
  route: RouteState;
  navigate: (newState: Partial<RouteState>) => void;
  replace: (newState: RouteState) => void;
  sidebarSpace: Space | null;
  setSidebarSpace: Setter<Space | null>;
  handleEnterSpace: (space: Space) => void;
  handleExitSpace: () => void;
  showMobileNavDrawer: boolean;
  setShowMobileNavDrawer: Setter<boolean>;
  mobileNavDrawerId: string;
  handleNewThread: () => void;
  navigateToChat: (spaceId?: string, threadId?: string) => void;
  replaceToChat: (spaceId?: string) => void;
  navigateToPreferredChat: () => void;
  preferredSpace: Space | undefined;
  preferredSpaceId: string | undefined;
  routeSpaceId: string | undefined;
  selectedSpaceId: string | null;
  waitingForSpaceResolution: boolean;
  runSidebarAction: (action: () => void | Promise<void>) => void;
}

const NavigationContext = createContext<NavigationContextValue>();

export const NavigationProvider: ParentComponent = (props) => {
  const auth = useAuth();
  const router = useRouter();
  const { t } = useI18n();
  const breakpoint = useBreakpoint();

  const [sidebarSpaceSignal, setSidebarSpaceSignal] = createSignal<
    Space | null
  >(null);
  const [showMobileNavDrawerSignal, setShowMobileNavDrawerSignal] =
    createSignal(false);

  createEffect(() => {
    if (!breakpoint.isMobile) {
      setShowMobileNavDrawerSignal(false);
    }
  });

  createEffect(() => {
    if (!breakpoint.isMobile) return;
    void router.route;
    setShowMobileNavDrawerSignal(false);
  });

  const personalLabel = createMemo(() => t("personal"));
  const preferredSpace = createMemo(() =>
    getPersonalSpace(auth.spaces, personalLabel()) || auth.spaces[0] ||
    undefined
  );
  const preferredSpaceId = createMemo(() => {
    const space = preferredSpace();
    return space ? getSpaceIdentifier(space) : undefined;
  });
  const routeSpaceId = createMemo(() => {
    const route = router.route;
    if (!route.spaceId) return undefined;
    const space = findSpaceByIdentifier(
      auth.spaces,
      route.spaceId,
      personalLabel(),
    );
    return space ? getSpaceIdentifier(space) : undefined;
  });
  const selectedSpaceId = createMemo(() => {
    const route = router.route;
    return route.spaceId ? routeSpaceId() ?? null : preferredSpaceId() ?? null;
  });
  const waitingForSpaceResolution = createMemo(() => {
    const route = router.route;
    return Boolean(route.spaceId) && !routeSpaceId() && !auth.spacesLoaded;
  });
  const mutateSidebarSpace: Setter<Space | null> = (next) => {
    const current = sidebarSpaceSignal() ?? null;
    const value = typeof next === "function" ? next(current) : next;
    setSidebarSpaceSignal(() => value);
    return value;
  };

  const mutateShowMobileNavDrawer: Setter<boolean> = (next) => {
    const current = showMobileNavDrawerSignal() ?? false;
    const value = typeof next === "function" ? next(current) : next;
    setShowMobileNavDrawerSignal(() => value);
    return value;
  };

  const navigateToChat = (spaceId?: string, threadId?: string) => {
    if (spaceId && threadId) {
      router.navigate({
        view: "chat",
        spaceId,
        threadId,
        runId: undefined,
        messageId: undefined,
      });
      return;
    }
    if (spaceId) {
      router.navigate({
        view: "chat",
        spaceId,
        threadId: undefined,
        runId: undefined,
        messageId: undefined,
      });
      return;
    }
    router.navigate({
      view: "chat",
      threadId: undefined,
      runId: undefined,
      messageId: undefined,
    });
  };

  const replaceToChat = (spaceId?: string) => {
    if (spaceId) {
      router.replace({
        view: "chat",
        spaceId,
        runId: undefined,
        messageId: undefined,
      });
      return;
    }
    router.replace({ view: "chat", runId: undefined, messageId: undefined });
  };

  const navigateToPreferredChat = () => {
    navigateToChat(preferredSpaceId());
  };

  const handleEnterSpace = (space: Space) => {
    mutateSidebarSpace(space);
    router.navigate({
      view: "chat",
      spaceId: getSpaceIdentifier(space),
      threadId: undefined,
      runId: undefined,
      messageId: undefined,
    });
  };

  const handleExitSpace = () => {
    mutateSidebarSpace(null);
    router.replace({
      view: "chat",
      spaceId: preferredSpaceId(),
      runId: undefined,
      messageId: undefined,
    });
  };

  const handleNewThread = () => {
    const spaceId = preferredSpaceId();
    if (!spaceId) return;
    navigateToChat(spaceId);
  };

  const runSidebarAction = (action: () => void | Promise<void>) => {
    if (breakpoint.isMobile) {
      mutateShowMobileNavDrawer(false);
    }
    void action();
  };

  const value: NavigationContextValue = {
    get route() {
      return router.route;
    },
    get navigate() {
      return router.navigate;
    },
    get replace() {
      return router.replace;
    },
    get sidebarSpace() {
      return sidebarSpaceSignal() ?? null;
    },
    setSidebarSpace: mutateSidebarSpace,
    handleEnterSpace,
    handleExitSpace,
    get showMobileNavDrawer() {
      return showMobileNavDrawerSignal() ?? false;
    },
    setShowMobileNavDrawer: mutateShowMobileNavDrawer,
    mobileNavDrawerId,
    handleNewThread,
    navigateToChat,
    replaceToChat,
    navigateToPreferredChat,
    get preferredSpace() {
      return preferredSpace();
    },
    get preferredSpaceId() {
      return preferredSpaceId();
    },
    get routeSpaceId() {
      return routeSpaceId();
    },
    get selectedSpaceId() {
      return selectedSpaceId();
    },
    get waitingForSpaceResolution() {
      return waitingForSpaceResolution();
    },
    runSidebarAction,
  };

  return (
    <NavigationContext.Provider value={value}>
      {props.children}
    </NavigationContext.Provider>
  );
};

export function useNavigation(): NavigationContextValue {
  const context = useContext(NavigationContext);
  if (!context) {
    throw new Error("useNavigation must be used within a NavigationProvider");
  }
  return context;
}
