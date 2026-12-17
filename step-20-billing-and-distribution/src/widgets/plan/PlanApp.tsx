import React, { useState } from "react";
import { WidgetShell } from "../components";
import { payloadFrom, useWidgetApp } from "../shared";

type PlanPayload = {
  planId: string;
  planName: string;
  status: string;
  month: string;
  toolCalls: number;
  toolCallLimit: number;
  reportRuns: number;
  reportRunLimit: number;
  upgradeUrl: string;
  cacheScope: string;
};

function readPayload(value: unknown): PlanPayload | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.planId !== "string") return null;
  return value as PlanPayload;
}

function percent(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
}

function UsageBar({ label, used, limit }: { label: string; used: number; limit: number }) {
  const value = percent(used, limit);
  const remaining = Math.max(0, limit - used);
  return (
    <section style={{ marginTop: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13 }}>
        <strong>{label}</strong>
        <span style={{ opacity: 0.85 }}>
          {used} / {limit} used · {remaining} left
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
        style={{
          height: 8,
          marginTop: 6,
          borderRadius: 999,
          background: "Canvas",
          border: "1px solid currentColor",
          overflow: "hidden",
        }}
      >
        <div style={{ height: "100%", width: `${value}%`, background: "AccentColor" }} />
      </div>
      <p style={{ margin: "4px 0 0", fontSize: 11, opacity: 0.75 }}>{value}% of this month&apos;s limit</p>
    </section>
  );
}

export function PlanApp() {
  const [payload, setPayload] = useState<PlanPayload | null>(null);
  const { isConnected, error: connectError } = useWidgetApp((result) => {
    setPayload(readPayload(payloadFrom(result)));
  });

  return (
    <WidgetShell>
      <h2 style={{ margin: 0, fontSize: 17 }}>Your Stockroom plan</h2>
      <p style={{ margin: "4px 0 0", fontSize: 12, opacity: 0.78 }}>
        {connectError?.message ?? (!isConnected ? "Connecting…" : payload ? `${payload.planName} · ${payload.status}` : "Waiting for your plan…")}
      </p>
      {payload ? (
        <>
          <p style={{ margin: "8px 0 0", fontSize: 12, opacity: 0.8 }}>Usage for {payload.month}</p>
          <UsageBar label="Tool calls" used={payload.toolCalls} limit={payload.toolCallLimit} />
          <UsageBar label="Report runs" used={payload.reportRuns} limit={payload.reportRunLimit} />
          <p style={{ margin: "12px 0 0", fontSize: 12 }}>
            <a href={payload.upgradeUrl} target="_blank" rel="noreferrer">
              Compare plans and upgrade in the browser
            </a>
          </p>
          <p style={{ margin: "6px 0 0", fontSize: 11, opacity: 0.7 }}>
            Payment happens outside the chat. This widget never collects card details.
          </p>
        </>
      ) : (
        <p style={{ marginTop: 12, opacity: 0.8 }}>Your current plan and this month&apos;s usage will appear here.</p>
      )}
    </WidgetShell>
  );
}
