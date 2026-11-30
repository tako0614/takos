import type { JSX } from "solid-js";
import { ConfirmDialogRenderer } from "./components/common/ConfirmDialog.tsx";
import { CookieConsentBanner } from "./components/common/CookieConsentBanner.tsx";
import { ToastRenderer } from "./components/common/Toast.tsx";
import { AppModals } from "./components/layout/AppModals.tsx";
import { exactRpc, rpcJson } from "./lib/rpc.ts";
import { getErrorMessage } from "./lib/errors.ts";
import { getSpaceIdentifier } from "./lib/spaces.ts";
import type { Space } from "./types/index.ts";
import { AuthProvider, useAuth } from "./hooks/useAuth.tsx";
import { ModalProvider, useModals } from "./store/modal.tsx";
import { NavigationProvider, useNavigation } from "./store/navigation.ts";
import { ThreadListProvider } from "./store/thread-list-context.tsx";
import { useI18n } from "./store/i18n.ts";
import { ChatSendRecoveryProvider } from "./hooks/chat-send-recovery.tsx";

function AppShell(props: { children?: JSX.Element }) {
  const auth = useAuth();
  const modal = useModals();
  const navigation = useNavigation();
  const i18n = useI18n();

  const handleCreateSpace = async (
    name: string,
    description: string,
    installFeaturedApps: boolean,
  ) => {
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    let space: Space;

    try {
      const response = await exactRpc.spaces.$post({
        json: {
          name: trimmedName,
          description: trimmedDescription || undefined,
          installFeaturedApps,
        },
      });
      const data = await rpcJson(response);
      space = data.space;
    } catch (error) {
      throw new Error(
        getErrorMessage(
          error,
          i18n.t("failedToCreate"),
        ),
      );
    }

    try {
      await auth.fetchSpaces(auth.user, {
        notifyOnError: false,
        throwOnError: true,
      });
    } catch (error) {
      throw new Error(
        getErrorMessage(error, i18n.t("failedToLoad")),
      );
    }

    modal.setShowCreateSpace(false);
    navigation.navigateToChat(getSpaceIdentifier(space));
  };

  return (
    <ChatSendRecoveryProvider principal={() => auth.user?.username ?? null} authState={() => auth.authState}>
      {props.children}
      <AppModals onCreateSpace={handleCreateSpace} />
      <ConfirmDialogRenderer />
      <ToastRenderer />
      <CookieConsentBanner />
    </ChatSendRecoveryProvider>
  );
}

function App(props: { children?: JSX.Element }) {
  return (
    <AuthProvider>
      <ModalProvider>
        <ThreadListProvider>
          <NavigationProvider>
            <AppShell>{props.children}</AppShell>
          </NavigationProvider>
        </ThreadListProvider>
      </ModalProvider>
    </AuthProvider>
  );
}

export default App;
