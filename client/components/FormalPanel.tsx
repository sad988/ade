import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  conformanceLabel,
  type FormalCheckRecord,
  type FormalPropertyState,
  type FormalState,
  formatTraceabilityTable,
} from "../../shared/formal";
import { conformanceTone, formalOverview, kernelTone, proofStatusTone, targetLevel } from "../lib/formal-helpers";
import { radius, rail, spacing } from "../lib/ui-tokens";
import { StatusBadge } from "./StatusBadge";
import { StatusDot, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

const CHECK_KIND_LABELS: Record<FormalCheckRecord["kind"], string> = {
  proof: "Chứng minh",
  recheck: "Kiểm lại",
  final: "Cổng cuối",
};

const CHECK_KIND_ICONS: Record<FormalCheckRecord["kind"], string> = {
  proof: "ShieldCheck",
  recheck: "RefreshCcw",
  final: "Flag",
};

const CHECK_OUTCOME_LABELS: Record<FormalCheckRecord["outcome"], string> = {
  accepted: "được chấp nhận",
  refused: "bị từ chối",
  usage: "sai cách gọi",
  limit: "vượt hạn mức",
  timeout: "hết thời gian",
  unavailable: "không khả dụng",
};

function formatCheckTimestamp(iso: string): string {
  return iso.replace("T", " ").slice(5, 19);
}

function formatCheckDuration(durationMs: number): string {
  return `${Math.round(durationMs / 100) / 10}s`;
}

function CodeBlock({ text, theme }: { text: string; theme: Theme }) {
  return (
    <View
      style={{
        padding: spacing.sm,
        borderRadius: radius.md,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <Text
        selectable
        style={{
          color: theme.colors.foreground,
          fontFamily: "monospace",
          fontSize: theme.fontSize?.sm ?? 12,
        }}
      >
        {text}
      </Text>
    </View>
  );
}

function EvidenceLabel({
  icon,
  label,
  meta,
  theme,
}: {
  icon: string;
  label: string;
  meta?: string;
  theme: Theme;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.xs }}>
      <Icon name={icon} size={13} color={theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>{label}</Text>
      {meta ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{meta}</Text>
      ) : null}
    </View>
  );
}

function PropertyRow({
  prop,
  formal,
  theme,
}: {
  prop: FormalPropertyState;
  formal: FormalState;
  theme: Theme;
}) {
  const [open, setOpen] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const colors = toneColors(theme, proofStatusTone(prop.status));
  return (
    <View
      style={{
        borderRadius: radius.md,
        overflow: "hidden",
        flexDirection: "row",
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <View style={{ width: rail.width, backgroundColor: colors.fg }} />
      <View style={{ flex: 1, padding: spacing.md, gap: spacing.sm }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((v) => !v)}
          style={{ gap: spacing.xs }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.xs }}>
            <Icon
              name={open ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
            <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "800" }}>
              {prop.id}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontFamily: "monospace",
                fontSize: smSize,
              }}
            >
              {prop.qualifiedName}
            </Text>
            <StatusBadge label={prop.status} tone={proofStatusTone(prop.status)} theme={theme} />
            <StatusBadge label={`kernel: ${prop.kernelRecheck}`} tone={kernelTone(prop.kernelRecheck)} theme={theme} />
            <StatusBadge
              label={conformanceLabel(prop.conformance)}
              tone={conformanceTone(prop.conformance, formal.conformanceMode)}
              theme={theme}
            />
          </View>
          <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>{prop.statement}</Text>
          {prop.requirementIds.length > 0 || prop.codeRefs.length > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              {prop.requirementIds.length > 0 ? `Truy vết ${prop.requirementIds.join(", ")}` : ""}
              {prop.requirementIds.length > 0 && prop.codeRefs.length > 0 ? " · " : ""}
              {prop.codeRefs.length > 0 ? `Mô hình hóa ${prop.codeRefs.join(", ")}` : ""}
            </Text>
          ) : null}
        </Pressable>
        {open ? (
          <View style={{ gap: spacing.sm }}>
            {prop.lastError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>{prop.lastError}</Text>
            ) : null}
            {prop.signature ? (
              <>
                <EvidenceLabel icon="PenLine" label="Chữ ký đã duyệt" theme={theme} />
                <CodeBlock text={`${prop.theorem} : ${prop.signature}`} theme={theme} />
              </>
            ) : null}
            {prop.lockedType ? (
              <>
                <EvidenceLabel
                  icon="Lock"
                  label="Mệnh đề đã chứng minh"
                  meta={`khóa lúc ${prop.lockedAt?.replace("T", " ").slice(0, 16) ?? ""}`}
                  theme={theme}
                />
                <CodeBlock text={prop.lockedType} theme={theme} />
              </>
            ) : null}
            {prop.kernelOutput ? (
              <>
                <EvidenceLabel
                  icon="Cpu"
                  label="antt-core (kernel đã được chứng minh)"
                  meta="mệnh đề, những gì nó dựa vào, các tiên đề"
                  theme={theme}
                />
                <CodeBlock text={prop.kernelOutput} theme={theme} />
              </>
            ) : null}
            {prop.standalonePrint ? (
              <>
                <EvidenceLabel
                  icon="Terminal"
                  label="Term lõi như kernel đã chấp nhận"
                  meta="phần cuối của `antt print --standalone`"
                  theme={theme}
                />
                <CodeBlock text={prop.standalonePrint} theme={theme} />
              </>
            ) : null}
            {prop.conformanceEvidence.length > 0 ? (
              <View style={{ gap: spacing.xs }}>
                <EvidenceLabel icon="ListChecks" label="Bằng chứng về độ khớp mã" theme={theme} />
                {prop.conformanceEvidence.map((e) => (
                  <View
                    key={e}
                    style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing.xs }}
                  >
                    <StatusDot color={theme.colors.foregroundMuted} size={7} />
                    <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: smSize }}>
                      {e}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function ProofCheckRow({ check, theme }: { check: FormalCheckRecord; theme: Theme }) {
  const smSize = theme.fontSize?.sm ?? 12;
  const colors = toneColors(theme, check.ok ? "success" : "danger");
  return (
    <View
      style={{
        borderRadius: radius.md,
        overflow: "hidden",
        flexDirection: "row",
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <View style={{ width: rail.width, backgroundColor: colors.fg }} />
      <View style={{ flex: 1, padding: spacing.sm, gap: spacing.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.xs }}>
          <Icon name={CHECK_KIND_ICONS[check.kind]} size={13} color={colors.fg} />
          <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "800" }}>
            {CHECK_KIND_LABELS[check.kind]}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {formatCheckTimestamp(check.at)}
          </Text>
          <StatusBadge
            label={check.ok ? "Đạt" : "Không đạt"}
            tone={check.ok ? "success" : "danger"}
            theme={theme}
            dot
          />
          {check.freshCache ? <StatusBadge label="cache trống" tone="neutral" theme={theme} /> : null}
        </View>
        <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
          {CHECK_OUTCOME_LABELS[check.outcome]}
          {check.verdict ? ` · ${check.verdict}` : ""} · {formatCheckDuration(check.durationMs)}
          {check.holes > 0 ? ` · ${check.holes} lỗ hổng` : ""}
          {check.issues.length > 0 ? ` · ${check.issues.length} vấn đề` : ""}
        </Text>
        {check.axioms.length > 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Tiên đề: {check.axioms.join(", ")}
          </Text>
        ) : null}
        {check.issues.length > 0 ? (
          <Text numberOfLines={2} style={{ color: theme.colors.statusDanger, fontSize: smSize }}>
            Vấn đề đầu tiên: {check.issues[0]}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** Headline badges for the formal card header. */
export function FormalHeaderBadges({ formal, theme }: { formal: FormalState; theme: Theme }) {
  const o = formalOverview(formal);
  return (
    <>
      <StatusBadge label={o.label} tone={o.tone} theme={theme} />
      <StatusBadge label={`kernel ${o.kernelPassed}/${o.total}`} tone={o.kernelPassed === o.total ? "success" : "neutral"} theme={theme} />
      <StatusBadge
        label={`mã ${o.atTarget}/${o.total} đạt ${targetLevel(formal.conformanceMode).replace("_", " ")}`}
        tone={o.atTarget === o.total ? "success" : "warning"}
        theme={theme}
      />
    </>
  );
}

export function FormalPanel({ formal, theme, compact = false }: { formal: FormalState; theme: Theme; compact?: boolean }) {
  const smSize = theme.fontSize?.sm ?? 12;
  const recent = formal.checks.slice(-6).reverse();
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        Được chứng minh trên một mô hình tại {formal.root} (thư viện {formal.libraryName}). Bản thân chứng minh không khẳng
        định mã là đúng: cột độ khớp cho thấy mã gắn với mô hình chặt đến mức nào. Tiên đề được phép:{" "}
        {formal.allowedAxioms.join(", ") || "không có"} · phần mở rộng native: {formal.nativeExtensions.join(", ") || "không có"}
        {formal.approvedAt ? ` · mệnh đề đã khóa lúc ${formal.approvedAt.replace("T", " ").slice(0, 16)}` : " · chưa được duyệt"}.
      </Text>
      {/* The six-column table does not fit a phone; the rows below carry the same facts per property. */}
      {formal.properties.length > 0 && !compact ? <Markdown>{formatTraceabilityTable(formal)}</Markdown> : null}
      {formal.properties.map((p) => (
        <PropertyRow key={p.id} prop={p} formal={formal} theme={theme} />
      ))}
      {recent.length > 0 ? (
        <View style={{ gap: spacing.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.xs }}>
            <Icon name="ShieldCheck" size={14} color={theme.colors.foreground} />
            <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "800" }}>
              Lượt chạy cổng duyệt chứng minh
            </Text>
            <StatusBadge label={`${formal.proofAttempts} lần thử`} tone="neutral" theme={theme} />
          </View>
          {recent.map((c, index) => (
            <ProofCheckRow key={`${c.at}-${c.kind}-${index}`} check={c} theme={theme} />
          ))}
        </View>
      ) : null}
    </View>
  );
}
