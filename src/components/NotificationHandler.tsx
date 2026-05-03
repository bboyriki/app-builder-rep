import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { useRouterState } from "@tanstack/react-router";
import { useSelectChat } from "../hooks/useSelectChat";
import { ipc } from "../ipc/types";
import { showWarning } from "../lib/toast";

import {
  resolveAppIdForChat,
  resolveAppNameForAppId,
  resolveChatSummary,
} from "../lib/chatUtils";

import { useSettings } from "../hooks/useSettings";

// Auto-close timer for completion notifications (give user enough time to navigate to chat completed)
const AUTO_CLOSE_MS = 10_000;

// Truncate text with ellipsis at word boundary
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const spaceIdx = text.lastIndexOf(" ", limit);
  return text.slice(0, spaceIdx > 0 ? spaceIdx : limit) + "...";
}

/**
 * Handles all OS-level notifications (Completions, Agent Consent, MCP Consent).
 * Listens for browser events for completions and IPC events for consent.
 */
export function NotificationHandler() {
  const { selectChat } = useSelectChat();
  const queryClient = useQueryClient();
  const { settings } = useSettings();

  const selectChatRef = useRef(selectChat);
  const notificationsEnabled = settings?.enableChatEventNotifications === true;
  const notificationsEnabledRef = useRef(notificationsEnabled);
  const completionPermissionPromptedRef = useRef(false);

  // Track actual route to detect when user is viewing other page (not just chat)
  const routerState = useRouterState();
  const currentRouteRef = useRef({
    pathname: routerState.location.pathname,
    chatIdFromRoute: routerState.location.search.id as number | undefined,
  });
  useEffect(() => {
    currentRouteRef.current = {
      pathname: routerState.location.pathname,
      chatIdFromRoute: routerState.location.search.id as number | undefined,
    };
  }, [routerState.location.pathname, routerState.location.search.id]);

  // Update notificationsEnabled when setting changes
  useEffect(() => {
    notificationsEnabledRef.current = notificationsEnabled;
  }, [notificationsEnabled]);

  // Track notifications and timers for auto-close
  const autoCloseTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  const notificationsRef = useRef(new Map<string, Notification>());

  useEffect(() => {
    selectChatRef.current = selectChat;
  }, [selectChat]);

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
        // Only clear state if this is the same notification instance currently tracked
        if (notificationsRef.current.get(tag) !== notification) return;
        const timer = autoCloseTimersRef.current.get(tag);
        if (timer) clearTimeout(timer);
        notificationsRef.current.delete(tag);
        autoCloseTimersRef.current.delete(tag);
      };

      if (autoClose) {
        const timer = setTimeout(() => {
          notification.close();
          cleanup();
        }, AUTO_CLOSE_MS);
        autoCloseTimersRef.current.set(tag, timer);
      }

      notification.onclose = cleanup;

      notification.onclick = async () => {
        ipc.system.focusWindow().catch(console.error);

        // Navigate to chat if we have a valid chatId (agent/MCP in-chat tools).
        // Skip navigation for global MCP tools where chatId is 0.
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
   * Centralizes permission gating
   */
  const handleConsentRequest = useCallback(
    async (params: {
      chatId?: number;
      toolName: string;
      sourceLabel?: string;
      tagPrefix: string;
    }) => {
      const id = params.chatId ?? 0;
      // For consent requests: only show OS notification when app is unfocused/minimized.
      const shouldNotify = !document.hasFocus();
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
      // OS Notification ( blocking Urgent - Bypasses Informational Toggle)
      const chatSummary =
        id > 0 ? await resolveChatSummary(id, queryClient) : null;
      const appName = chatSummary?.appId
        ? await resolveAppNameForAppId(chatSummary.appId, queryClient)
        : "Dyad";
      const title = id > 0 ? appName : (params.sourceLabel ?? "Dyad"); // user knows which app is making the request

      showNativeNotification({
        chatId: id,
        title,
        body: `"${params.toolName}" needs your approval.`,
        // Include toolName in tag to avoid collision when same chat has multiple consent requests
        tag: `${params.tagPrefix}-${id}-${params.toolName}`,
        requireInteraction: true,
      });
    },
    [queryClient, requestNotificationPermission, showNativeNotification],
  );

  useEffect(() => {
    const handleCompletion = async (
      event: CustomEvent<{ chatId: number; title?: string }>,
    ) => {
      const { chatId, title: summary } = event.detail;
      // Check if user is actually viewing this chat on the /chat route
      // (selectedChatId persists when navigating to settings/other routes)
      const isViewingThisChat =
        currentRouteRef.current.pathname === "/chat" &&
        currentRouteRef.current.chatIdFromRoute === chatId;
      const shouldNotify =
        !document.hasFocus() ||
        !isViewingThisChat ||
        document.visibilityState === "hidden";

      if (!notificationsEnabledRef.current || !shouldNotify) return;

      // In some environments (tests / hardened webviews), Notification may be unavailable.
      // Avoid reading Notification.permission in those cases.
      if (typeof Notification === "undefined") return;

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

      // Only warn if permission is permanently denied (user must go to System Settings)
      // When permission is 'default', we silently request it without confusing toast
      if (
        !completionPermissionPromptedRef.current &&
        Notification.permission === "denied"
      ) {
        completionPermissionPromptedRef.current = true;
        showWarning(
          "Enable OS notifications in System Settings to receive chat completion alerts.",
        );
      }

      // Silently request permission when it's 'default' (not yet asked)
      if (
        !completionPermissionPromptedRef.current &&
        Notification.permission === "default"
      ) {
        completionPermissionPromptedRef.current = true;
        const permission = await requestNotificationPermission();
        if (permission === "granted") {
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
    truncate,
    showNativeNotification,
    requestNotificationPermission,
  ]);

  // Agent Tool Consent Listener (IPC)
  useEffect(() => {
    const unsubscribe = ipc.events.agent.onConsentRequest(async (payload) => {
      handleConsentRequest({
        chatId: payload.chatId,
        toolName: payload.toolName,
        tagPrefix: "dyad-agent-consent",
      }).catch(console.error);
    });
    return () => unsubscribe();
  }, [handleConsentRequest]);

  // MCP Tool Consent Listener (IPC)
  useEffect(() => {
    const unsubscribe = ipc.events.mcp.onConsentRequest(async (payload) => {
      handleConsentRequest({
        chatId: payload.chatId,
        toolName: payload.toolName,
        sourceLabel: payload.serverName || "an MCP server",
        tagPrefix: "dyad-mcp-consent",
      }).catch(console.error);
    });
    return () => unsubscribe();
  }, [handleConsentRequest]);

  // Close notifications when window gains focus (user returned to app)
  useEffect(() => {
    const handleFocus = () => {
      // Close all notifications - user is back in the app
      for (const notification of notificationsRef.current.values()) {
        notification.close();
      }
      // Clear all timers and refs
      for (const timer of autoCloseTimersRef.current.values()) {
        clearTimeout(timer);
      }
      autoCloseTimersRef.current.clear();
      notificationsRef.current.clear();
    };

    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, []);

  return null;
}
