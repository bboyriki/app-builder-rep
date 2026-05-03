import { createRootRoute, Outlet } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import Layout from "../app/layout";
import { useCallback, useEffect, useRef } from "react";
import { useSelectChat } from "../hooks/useSelectChat";
import { ipc } from "../ipc/types";
import { systemClient } from "../ipc/types/system";
import { useAtomValue } from "jotai";
import { selectedChatIdAtom } from "../atoms/chatAtoms";
import { showWarning } from "../lib/toast";

import {
  resolveAppIdForChat,
  resolveAppNameForAppId,
  resolveChatSummary,
} from "../lib/chatUtils";

import { useSettings } from "../hooks/useSettings";

export const rootRoute = createRootRoute({
  component: () => (
    <Layout>
      <NotificationHandler />
      <Outlet />
    </Layout>
  ),
});

/**
 * Handles all OS-level notifications (Completions, Agent Consent, MCP Consent).
 * Listens for browser events for completions and IPC events for consent.
 */
function NotificationHandler() {
  const { selectChat } = useSelectChat();
  const queryClient = useQueryClient();
  const { settings } = useSettings();
  const selectedChatId = useAtomValue(selectedChatIdAtom);

  const selectChatRef = useRef(selectChat);
  const selectedChatIdRef = useRef(selectedChatId);
  const notificationsEnabled = settings?.enableChatEventNotifications === true;
  const completionPermissionPromptedRef = useRef(false);

  const truncate = useCallback((text: string, limit: number) => {
    if (text.length <= limit) return text;
    const spaceIdx = text.lastIndexOf(" ", limit);
    return text.slice(0, spaceIdx > 0 ? spaceIdx : limit) + "...";
  }, []);

  // Track notifications and timers for deduplication/auto-close
  const autoCloseTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  const notificationsRef = useRef(new Map<string, Notification>());

  useEffect(() => {
    selectChatRef.current = selectChat;
  }, [selectChat]);

  useEffect(() => {
    selectedChatIdRef.current = selectedChatId;
  }, [selectedChatId]);

  const requestNotificationPermission = useCallback(async () => {
    if (typeof Notification === "undefined") return "denied" as const;
    if (Notification.permission !== "default") return Notification.permission;
    return Notification.requestPermission();
  }, []);

  // Shared helper for showing/closing native notifications
  const showNativeNotification = useCallback(
    async (params: {
      chatId: number;
      title: string;
      body: string;
      tag: string;
      requireInteraction?: boolean;
      autoClose?: boolean;
    }) => {
      const { chatId, title, body, tag, requireInteraction, autoClose } =
        params;

      // Deduplicate by tag to avoid collisions (especially when chatId is 0/missing)
      notificationsRef.current.get(tag)?.close();
      const existingTimer = autoCloseTimersRef.current.get(tag);
      if (existingTimer) clearTimeout(existingTimer);

      const notification = new Notification(title, {
        body,
        tag,
        requireInteraction,
      });
      notificationsRef.current.set(tag, notification);

      const cleanup = () => {
        notificationsRef.current.delete(tag);
        autoCloseTimersRef.current.delete(tag);
      };

      if (autoClose) {
        const timer = setTimeout(() => {
          notification.close();
          cleanup();
        }, 10000);
        autoCloseTimersRef.current.set(tag, timer);
      }

      notification.onclose = cleanup;

      notification.onclick = async () => {
        systemClient.focusWindow();

        // Treat 0 as a sentinel for "no chat context" (e.g. global MCP)
        if (chatId > 0) {
          const appId = await resolveAppIdForChat(chatId, queryClient);
          if (appId) {
            selectChatRef.current({ chatId, appId });
          } else {
            showWarning("Could not navigate to chat: context lost.");
          }
        }
        notification.close();
      };
    },
    [queryClient],
  );

  /**
   * Unified logic for handling Agent and MCP consent requests.
   * Centralizes permission gating, truncation, and fallback pings.
   */
  const handleConsentRequest = useCallback(
    async (params: {
      chatId?: number;
      toolName: string;
      sourceLabel?: string; // e.g. Server Name or "Agent"
      tagPrefix: string;
    }) => {
      const id = params.chatId ?? 0;
      // Global tools (id=0) trigger OS alerts based on focus, not chat-id mismatch.
      const isDifferentChat = id > 0 && selectedChatIdRef.current !== id;
      const shouldNotify = !document.hasFocus() || isDifferentChat;

      if (!shouldNotify) return;

      let currentPermission =
        typeof Notification !== "undefined"
          ? Notification.permission
          : "denied";

      if (currentPermission === "default") {
        currentPermission = await requestNotificationPermission();
      }

      // Fallback Warning (Urgent)
      if (currentPermission !== "granted") {
        const target = params.sourceLabel
          ? ` from "${params.sourceLabel}"`
          : "";
        showWarning(
          `"${params.toolName}"${target} needs your approval. OS notifications are not granted.`,
        );
        return;
      }

      // OS Notification (Urgent - Bypasses Informational Toggle)
      const chatSummary =
        id > 0 ? await resolveChatSummary(id, queryClient) : null;
      const appName = chatSummary?.appId
        ? await resolveAppNameForAppId(chatSummary.appId, queryClient)
        : "Dyad";
      const title = id > 0 ? appName : (params.sourceLabel ?? "Dyad");

      showNativeNotification({
        chatId: id,
        title,
        body: `"${params.toolName}" needs your approval.`,
        tag: `${params.tagPrefix}-${id || params.toolName}`,
        requireInteraction: true,
      });
    },
    [queryClient, requestNotificationPermission, showNativeNotification],
  );

  //  Chat Completion Listener
  useEffect(() => {
    const handleCompletion = async (
      event: CustomEvent<{ chatId: number; title?: string }>,
    ) => {
      const { chatId, title: summary } = event.detail;
      const isDifferentChat = selectedChatIdRef.current !== chatId;
      const shouldNotify = !document.hasFocus() || isDifferentChat;

      if (!notificationsEnabled || !shouldNotify) return;

      if (Notification.permission === "granted") {
        const chatSummary = await resolveChatSummary(chatId, queryClient);
        const appName = chatSummary?.appId
          ? await resolveAppNameForAppId(chatSummary.appId, queryClient)
          : "Dyad";
        const chatTitle = chatSummary?.title ?? null;

        const bodyContext = summary || chatTitle || "Chat response completed";
        const trimmed = truncate(bodyContext, 60);

        showNativeNotification({
          chatId,
          title: appName,
          body: trimmed,
          tag: `dyad-chat-complete-${chatId}`,
          autoClose: true,
        });
        return;
      }

      if (!completionPermissionPromptedRef.current) {
        completionPermissionPromptedRef.current = true;
        showWarning(
          "Allow OS notifications to receive chat completion alerts.",
        );

        if (Notification.permission === "default") {
          const permission = await requestNotificationPermission();
          if (permission === "granted") {
            const chatSummary = await resolveChatSummary(chatId, queryClient);
            const appName = chatSummary?.appId
              ? await resolveAppNameForAppId(chatSummary.appId, queryClient)
              : "Dyad";
            const chatTitle = chatSummary?.title ?? null;

            const bodyContext =
              summary || chatTitle || "Chat response completed";
            const trimmed = truncate(bodyContext, 60);

            showNativeNotification({
              chatId,
              title: appName,
              body: trimmed,
              tag: `dyad-chat-complete-${chatId}`,
              autoClose: true,
            });
          }
        }
      }
    };

    window.addEventListener("dyad-stream-completion" as any, handleCompletion);
    return () =>
      window.removeEventListener(
        "dyad-stream-completion" as any,
        handleCompletion,
      );
  }, [
    queryClient,
    notificationsEnabled,
    truncate,
    showNativeNotification,
    requestNotificationPermission,
  ]);

  // 2. Agent Tool Consent Listener (IPC)
  useEffect(() => {
    const unsubscribe = ipc.events.agent.onConsentRequest(async (payload) => {
      handleConsentRequest({
        chatId: payload.chatId,
        toolName: payload.toolName,
        tagPrefix: "dyad-agent-consent",
      });
    });
    return () => unsubscribe();
  }, [handleConsentRequest]);

  // 3. MCP Tool Consent Listener (IPC)
  useEffect(() => {
    const unsubscribe = ipc.events.mcp.onConsentRequest(async (payload) => {
      handleConsentRequest({
        chatId: payload.chatId,
        toolName: payload.toolName,
        sourceLabel: payload.serverName || payload.serverId.toString(),
        tagPrefix: "dyad-mcp-consent",
      });
    });
    return () => unsubscribe();
  }, [handleConsentRequest]);

  return null;
}
