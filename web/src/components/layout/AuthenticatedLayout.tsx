import type { JSX } from "solid-js";
import { createEffect, onCleanup, Show } from "solid-js";
import { UnifiedSidebar } from "../navigation/UnifiedSidebar.tsx";
import {
  type SidebarCallbacks,
  SidebarContext,
} from "../navigation/SidebarContext.tsx";
import { MobileBottomNav, type NavItem } from "./MobileBottomNav.tsx";
import { MobileDrawer } from "./MobileDrawer.tsx";
import { MobileHeader } from "./MobileHeader.tsx";
import { getSpaceIdentifier } from "../../lib/spaces.ts";
import { useBreakpoint } from "../../hooks/useBreakpoint.ts";
import { useI18n } from "../../store/i18n.ts";
import { useAuth } from "../../hooks/useAuth.tsx";
import { buildStorageNavigationState } from "../../views/storage/storage-page-state.ts";
import { useModals } from "../../store/modal.tsx";
import { useNavigation } from "../../store/navigation.ts";
import { useThreadList } from "../../store/thread-list-context.tsx";
import type { View } from "../../types/index.ts";
import { McpToolConfirmationCenter } from "./McpToolConfirmationCenter.tsx";

const MAIN_CONTENT_ID = "main-content";

function getMobileActiveItem(view: View): NavItem | undefined {
  switch (view) {
    case "memory":
      return "memory";
    case "chat":
      return "chat";
    // Views without a bottom-nav tab (apps / connections / storage / source /
    // store / settings /
    // profile / legal …) highlight nothing rather than falsely lighting chat.
    default:
      return undefined;
  }
}

export function AuthenticatedLayout(props: { children: JSX.Element }) {
  const { t } = useI18n();
  const breakpoint = useBreakpoint();
  const auth = useAuth();
  const modal = useModals();
  const navigation = useNavigation();
  const threads = useThreadList();

  createEffect(() => {
    const root = globalThis.document?.documentElement;
    if (!root) return;
    if (breakpoint.isMobile) {
      root.style.setProperty(
        "--cookie-banner-bottom",
        "calc(var(--nav-height-mobile) + var(--spacing-safe-bottom))",
      );
    } else {
      root.style.removeProperty("--cookie-banner-bottom");
    }
    onCleanup(() => {
      root.style.removeProperty("--cookie-banner-bottom");
    });
  });

  const handleLogout = async () => {
    await auth.handleLogout();
    navigation.replace({ view: "home" });
  };

  const handleMobileNavigate = (item: NavItem) => {
    navigation.setShowMobileNavDrawer(false);
    switch (item) {
      case "chat":
        navigation.navigateToChat(navigation.selectedSpaceId ?? undefined);
        break;
      case "memory":
        navigation.navigate({ view: "memory" });
        break;
    }
  };

  const sidebarCallbacks: SidebarCallbacks = {
    onNewChat: () =>
      navigation.runSidebarAction(() => {
        navigation.handleNewThread();
      }),
    onNavigateStorage: () =>
      navigation.runSidebarAction(() => {
        const spaceId = navigation.selectedSpaceId;
        if (!spaceId) return;
        navigation.navigate(buildStorageNavigationState(spaceId, "/"));
      }),
    onNavigateApps: () =>
      navigation.runSidebarAction(() => {
        navigation.navigate({
          view: "apps",
          spaceId: navigation.selectedSpaceId ?? undefined,
          threadId: undefined,
        });
      }),
    onNavigateConnections: () =>
      navigation.runSidebarAction(() => {
        navigation.navigate({
          view: "connections",
          spaceId:
            navigation.selectedSpaceId ??
            navigation.preferredSpaceId ??
            undefined,
          connectionServer: undefined,
        });
      }),
    onNavigateMemory: () =>
      navigation.runSidebarAction(() => {
        navigation.navigate({ view: "memory" });
      }),
    onNavigateStore: () =>
      navigation.runSidebarAction(() => {
        navigation.navigate({ view: "store", storeTab: "discover" });
      }),
    onOpenSearch: () =>
      navigation.runSidebarAction(() => {
        modal.setShowSearch(true);
      }),
    onCreateSpace: () =>
      navigation.runSidebarAction(() => {
        modal.setShowCreateSpace(true);
      }),
    onSelectThread: (thread) =>
      navigation.runSidebarAction(() => {
        const spaceId = threads.spaceForThread(thread.id) ??
          navigation.selectedSpaceId ?? undefined;
        navigation.navigateToChat(spaceId, thread.id);
      }),
    onDeleteThread: (threadId) =>
      threads.deleteThread(threadId, () => {
        if (navigation.route.threadId === threadId) {
          navigation.navigateToChat(navigation.selectedSpaceId ?? undefined);
        }
      }),
    onToggleArchiveThread: threads.toggleArchiveThread,
    onOpenAgentModal: () =>
      navigation.runSidebarAction(() => {
        modal.setShowAgentModal(true);
      }),
    onOpenSpaceSettings: (wsId) =>
      navigation.runSidebarAction(() => {
        navigation.navigate({ view: "space-settings", spaceId: wsId });
      }),
    onOpenSettings: () =>
      navigation.runSidebarAction(() =>
        navigation.navigate({ view: "settings" }),
      ),
    onLogout: () => navigation.runSidebarAction(handleLogout),
    onEnterSpace: (ws) =>
      navigation.runSidebarAction(() => {
        navigation.handleEnterSpace(ws);
      }),
    onExitSpace: () =>
      navigation.runSidebarAction(() => {
        navigation.handleExitSpace();
      }),
    onNavigateSpaceChat: () =>
      navigation.runSidebarAction(() => {
        if (!navigation.sidebarSpace) return;
        navigation.navigate({
          view: "chat",
          spaceId: getSpaceIdentifier(navigation.sidebarSpace),
          threadId: undefined,
          runId: undefined,
          messageId: undefined,
        });
      }),
    onNavigateSpaceStorage: () =>
      navigation.runSidebarAction(() => {
        if (!navigation.sidebarSpace) return;
        navigation.navigate(
          buildStorageNavigationState(
            getSpaceIdentifier(navigation.sidebarSpace),
            "/",
          ),
        );
      }),
    onNavigateSpaceApps: () =>
      navigation.runSidebarAction(() => {
        if (!navigation.sidebarSpace) return;
        navigation.navigate({
          view: "apps",
          spaceId: getSpaceIdentifier(navigation.sidebarSpace),
          threadId: undefined,
        });
      }),
    onNavigateSpaceConnections: () =>
      navigation.runSidebarAction(() => {
        if (!navigation.sidebarSpace) return;
        navigation.navigate({
          view: "connections",
          spaceId: getSpaceIdentifier(navigation.sidebarSpace),
          connectionServer: undefined,
        });
      }),
    onNavigateSpaceSettings: () =>
      navigation.runSidebarAction(() => {
        if (!navigation.sidebarSpace) return;
        navigation.navigate({
          view: "space-settings",
          spaceId: getSpaceIdentifier(navigation.sidebarSpace),
        });
      }),
  };

  const sidebar = (
    <SidebarContext.Provider value={sidebarCallbacks}>
      <UnifiedSidebar
        activeView={navigation.route.view}
        spaceId={navigation.selectedSpaceId}
        spaces={auth.spaces}
        threads={threads.allThreads}
        threadsBySpace={threads.threadsBySpace}
        selectedThreadId={navigation.route.threadId ?? null}
        user={auth.user}
        sidebarSpace={navigation.sidebarSpace}
      />
    </SidebarContext.Provider>
  );

  return (
    <div class="flex flex-row h-[100dvh] w-screen overflow-hidden bg-white dark:bg-zinc-900">
      <a
        href={`#${MAIN_CONTENT_ID}`}
        class="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100] focus:rounded-lg focus:bg-zinc-900 focus:px-4 focus:py-3 focus:text-sm focus:font-medium focus:text-white dark:focus:bg-zinc-100 dark:focus:text-zinc-900"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById(MAIN_CONTENT_ID)?.focus();
        }}
      >
        {t("skipToMainContent")}
      </a>
      <Show when={!breakpoint.isMobile}>{sidebar}</Show>
      <Show when={breakpoint.isMobile}>
        <MobileDrawer
          isOpen={navigation.showMobileNavDrawer}
          onClose={() => navigation.setShowMobileNavDrawer(false)}
          title={t("menu")}
          panelId={navigation.mobileNavDrawerId}
        >
          {sidebar}
        </MobileDrawer>
      </Show>
      <Show when={breakpoint.isMobile}>
        <MobileHeader
          onOpenMenu={() => navigation.setShowMobileNavDrawer(true)}
          isMenuOpen={navigation.showMobileNavDrawer}
          menuControlsId={navigation.mobileNavDrawerId}
          menuAriaLabel={t("openMenu")}
        />
      </Show>
      <main
        id={MAIN_CONTENT_ID}
        tabIndex={-1}
        class={`flex-1 flex flex-col min-w-0 min-h-0 focus:outline-none ${
          breakpoint.isMobile
            ? "pb-[calc(var(--nav-height-mobile)+var(--spacing-safe-bottom))] pt-[calc(48px+var(--spacing-safe-top,0px))]"
            : ""
        }`}
      >
        {props.children}
      </main>
      <Show when={breakpoint.isMobile}>
        <MobileBottomNav
          activeItem={getMobileActiveItem(navigation.route.view)}
          onNavigate={handleMobileNavigate}
        />
      </Show>
      <McpToolConfirmationCenter
        spaceId={() =>
          navigation.selectedSpaceId ?? navigation.preferredSpaceId ?? null
        }
      />
    </div>
  );
}
