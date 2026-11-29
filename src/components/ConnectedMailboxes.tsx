import React, { useState, useRef } from "react";
import { View, Text, Pressable, ActivityIndicator } from "react-native";
import { Mail, Unplug } from "lucide-react-native";
import type { Mailbox, Campaign } from "../domain";
import { api } from "../supabase";
import { AuditDialog, type AuditTheme } from "./AuditUi";
const sample: Mailbox = {
  id: "88888888-8888-4888-8888-888888888888",
  email: "you@agency.example",
  provider: "google",
  status: "connected",
};
export function ConnectedMailboxes({
  t,
  demo,
  mailboxes,
  campaigns,
  onChanged,
  onReconnect,
}: {
  t: AuditTheme;
  demo: boolean;
  mailboxes: Mailbox[];
  campaigns: Campaign[];
  onChanged: (id: string, disconnected: boolean) => Promise<void>;
  onReconnect: (provider: string) => void;
}) {
  const [selected, setSelected] = useState<Mailbox | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [demoRows, setDemoRows] = useState(() =>
      mailboxes.length ? mailboxes : [sample],
    );
  const lock = useRef(false);
  const rows = demo ? demoRows : mailboxes;
  const button = (
    label: string,
    onPress: () => void,
    destructive = false,
    disabled = false,
    accessibilityLabel = label,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      style={{
        minHeight: 44,
        paddingHorizontal: 15,
        paddingVertical: 11,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: destructive ? t.danger : t.border,
        backgroundColor: t.raised,
        opacity: disabled ? 0.5 : 1,
        flexDirection: "row",
        justifyContent: "center",
        alignItems: "center",
        gap: 8,
      }}
    >
      <Text
        style={{
          fontSize: 14,
          fontWeight: "600",
          color: destructive ? t.danger : t.text,
        }}
      >
        {label}
      </Text>
      {destructive && <Unplug size={16} color={t.danger} />}
    </Pressable>
  );
  async function confirm() {
    if (!selected || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const mailbox = selected;
    try {
      if (demo)
        setDemoRows((old) =>
          old.map((m) =>
            m.id === mailbox.id ? { ...m, status: "disconnected" } : m,
          ),
        );
      else
        await api("disconnect-mailbox", {
          mailbox_id: mailbox.id,
          confirmation: "DISCONNECT",
        });
      await onChanged(mailbox.id, true).catch(() => {});
      setSelected(null);
      setNotice(
        `${demo ? "Demo: " : ""}${mailbox.email} disconnected. Campaigns using it stay paused until you choose a sending account and launch them again.`,
      );
    } catch (e) {
      setError((e as Error).message);
      await onChanged(mailbox.id, false).catch(() => {});
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const affected = selected
    ? campaigns.filter(
        (c) =>
          c.mailbox_id === selected.id &&
          ["running", "scheduled"].includes(c.status),
      ).length
    : 0;
  return (
    <View
      style={{
        padding: 22,
        marginTop: 24,
        borderWidth: 1,
        borderColor: t.border,
        borderRadius: 14,
        backgroundColor: t.panel,
        gap: 15,
      }}
    >
      <Text style={{ fontSize: 20, fontWeight: "600", color: t.text }}>
        Connected accounts
      </Text>
      {demo && (
        <Text style={{ fontSize: 14, lineHeight: 22, color: t.muted }}>
          Demo email accounts · Disconnecting here changes sample data only.
        </Text>
      )}
      {!!notice && (
        <Text
          accessibilityRole="alert"
          style={{ color: t.accent, fontSize: 14, lineHeight: 22 }}
        >
          {notice}
        </Text>
      )}
      {rows.map((m) => (
        <View
          key={m.id}
          style={{
            paddingVertical: 16,
            borderBottomWidth: 1,
            borderColor: t.border,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 14,
          }}
        >
          <View style={{ flexGrow: 1, flexShrink: 1, gap: 8, minWidth: 180 }}>
            <View
              style={{ flexDirection: "row", gap: 9, alignItems: "center" }}
            >
              <Mail
                size={18}
                color={m.status === "connected" ? t.accent : t.muted}
              />
              <Text
                selectable
                style={{ color: t.text, fontSize: 15, flexShrink: 1 }}
              >
                {m.email}
              </Text>
            </View>
            <Text style={{ fontSize: 13, color: t.muted }}>
              {m.status === "disconnecting"
                ? "Sending stopped · disconnection pending"
                : m.status === "disconnected"
                  ? "Disconnected"
                  : m.status}
            </Text>
          </View>
          {m.status === "disconnected"
            ? button("Reconnect", () => {
                setError("");
                onReconnect(
                  ["google", "microsoft", "yahoo"].includes(m.provider)
                    ? m.provider
                    : "imap",
                );
              })
            : button(
                m.status === "disconnecting"
                  ? "Retry disconnect"
                  : "Disconnect",
                () => {
                  setSelected(m);
                  setError("");
                  setNotice("");
                },
                true,
                false,
                `${m.status === "disconnecting" ? "Retry disconnect" : "Disconnect"} ${m.email}`,
              )}
        </View>
      ))}
      {!rows.length && (
        <Text style={{ color: t.muted, fontSize: 15, lineHeight: 23 }}>
          No connected email accounts yet. Connect an account above.
        </Text>
      )}
      {selected && (
        <AuditDialog
          t={t}
          title="Disconnect email account?"
          closeLabel="Cancel disconnection"
          solid
          onClose={() => {
            if (!busy) {
              setSelected(null);
              setError("");
            }
          }}
        >
          <Text
            selectable
            style={{ color: t.text, fontSize: 18, fontWeight: "600" }}
          >
            {selected.email}
          </Text>
          <Text style={{ color: t.muted, fontSize: 16, lineHeight: 25 }}>
            AISAS will stop sending and syncing through this account.{" "}
            {affected
              ? `${affected} running or scheduled campaign${affected === 1 ? "" : "s"} will be paused.`
              : "Any running or scheduled campaigns using it will be paused."}{" "}
            Saved campaign and conversation history will remain available.
          </Text>
          <Text style={{ color: t.muted, fontSize: 14, lineHeight: 23 }}>
            You can connect this email again later. Campaigns will stay paused
            until you launch them again. Emails already handed to your provider
            may still be delivered.
          </Text>
          {!!error && (
            <Text
              accessibilityRole="alert"
              style={{ color: t.danger, fontSize: 14, lineHeight: 22 }}
            >
              {error}
            </Text>
          )}
          {busy && <ActivityIndicator color={t.accent} />}
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            {button(
              "Cancel",
              () => {
                setSelected(null);
                setError("");
              },
              false,
              busy,
            )}
            {button(
              busy ? "Disconnecting…" : "Disconnect account",
              () => void confirm(),
              true,
              busy,
            )}
          </View>
        </AuditDialog>
      )}
    </View>
  );
}
