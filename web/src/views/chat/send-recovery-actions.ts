import type { ChatSendRecovery } from "../../hooks/chat-send-recovery.tsx";

type RecoveryKind = ChatSendRecovery["kind"];

export function isDraftRecovery(kind: RecoveryKind): boolean {
  return kind === "unsent" || kind === "message-unknown";
}

export function requiresDismissConfirmation(kind: RecoveryKind): boolean {
  return isDraftRecovery(kind) || kind === "reply-unknown";
}

export function canRetryReplyDirectly(kind: RecoveryKind): boolean {
  return kind === "reply-rejected" || kind === "reply-known";
}

export function isCheckedUnknownReply(
  receipt: Pick<ChatSendRecovery, "kind" | "checked">,
): boolean {
  return receipt.kind === "reply-unknown" && !!receipt.checked;
}
