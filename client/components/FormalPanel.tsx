import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  conformanceLabel,
  type FormalPropertyState,
  type FormalState,
  formatTraceabilityTable,
} from "../../shared/formal";
import { conformanceTone, formalOverview, kernelTone, proofStatusTone, targetLevel } from "../lib/formal-helpers";
import { StatusBadge } from "./StatusBadge";

type Theme = PluginSurfaceProps["theme"];

function CodeBlock({ text, theme }: { text: string; theme: Theme }) {
  return (
    <View
      style={{
        padding: 8,
        borderRadius: 6,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <Text selectable style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: theme.fontSize?.sm ?? 12 }}>
        {text}
      </Text>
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
  return (
    <View
      style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, gap: 6 }}
    >
      <Pressable accessibilityRole="button" onPress={() => setOpen((v) => !v)} style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>{prop.id}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: smSize }}>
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
        <View style={{ gap: 6 }}>
          {prop.lastError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>{prop.lastError}</Text>
          ) : null}
          {prop.signature ? (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Chữ ký đã duyệt</Text>
              <CodeBlock text={`${prop.theorem} : ${prop.signature}`} theme={theme} />
            </>
          ) : null}
          {prop.lockedType ? (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                Mệnh đề đã chứng minh (khóa lúc {prop.lockedAt?.replace("T", " ").slice(0, 16) ?? ""})
              </Text>
              <CodeBlock text={prop.lockedType} theme={theme} />
            </>
          ) : null}
          {prop.kernelOutput ? (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                antt-core (kernel đã được chứng minh): mệnh đề, những gì nó dựa vào, các tiên đề
              </Text>
              <CodeBlock text={prop.kernelOutput} theme={theme} />
            </>
          ) : null}
          {prop.standalonePrint ? (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                Term lõi như kernel đã chấp nhận (phần cuối của `antt print --standalone`)
              </Text>
              <CodeBlock text={prop.standalonePrint} theme={theme} />
            </>
          ) : null}
          {prop.conformanceEvidence.length > 0 ? (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Bằng chứng về độ khớp mã</Text>
              {prop.conformanceEvidence.map((e) => (
                <Text key={e} style={{ color: theme.colors.foreground, fontSize: smSize }}>
                  • {e}
                </Text>
              ))}
            </>
          ) : null}
        </View>
      ) : null}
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
    <View style={{ gap: 10 }}>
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
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: smSize }}>
            Lượt chạy cổng duyệt chứng minh ({formal.proofAttempts} lần thử chứng minh)
          </Text>
          {recent.map((c) => (
            <Text key={`${c.at}-${c.kind}`} style={{ color: c.ok ? theme.colors.statusSuccess : theme.colors.statusDanger, fontSize: smSize }}>
              {c.at.replace("T", " ").slice(5, 19)} · {c.kind}
              {c.freshCache ? " (bộ nhớ đệm trống)" : ""} · {c.verdict ?? c.outcome} · {Math.round(c.durationMs / 100) / 10}s
              {c.issues.length > 0 ? ` · ${c.issues.length} vấn đề` : ""}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}
