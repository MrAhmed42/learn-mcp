import React from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react-with-deps";

export const APP_INFO = { name: "StockroomWidgets", version: "0.1.0" };
export const NO_CAPABILITIES = {};

function useStockroomApp(onToolResult: (r: any) => void) {
  const state = useApp({
    appInfo: APP_INFO,
    capabilities: NO_CAPABILITIES,
    onAppCreated: (app) => {
      app.ontoolresult = (r: any) => {
        try {
          onToolResult(r);
        } catch (err) {
          console.error("Widget tool result handler failed", err);
        }
      };
    },
  });
  useHostStyles(state.app, state.app?.getHostContext() ?? undefined);
  return state;
}

export function useWidgetApp(onToolResult: (r: any) => void) {
  return useStockroomApp(onToolResult);
}

export function payloadFrom(result: any): any {
  try {
    const sc = result?.structuredContent;
    if (sc && typeof sc === "object") return sc;
    const text = result?.content?.find((c: any) => c?.type === "text")?.text;
    if (typeof text === "string") {
      try {
        return JSON.parse(text);
      } catch {
        return {};
      }
    }
  } catch {
    // Ignore malformed tool results so the widget stays alive.
  }
  return {};
}
