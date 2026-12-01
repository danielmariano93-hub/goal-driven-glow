import { useEffect, useMemo, useRef, useState } from "react";
import { useAccounts } from "@/lib/db/finance";
import { HomeHeader } from "@/components/home/HomeHeader";
import { PeriodPicker } from "@/components/home/PeriodPicker";
import { HeroDisponivelCard } from "@/components/home/HeroDisponivelCard";
import { useBankBalanceGap } from "@/lib/openfinance/useBankBalanceGap";
import { RitmoUnificadoCard } from "@/components/home/RitmoUnificadoCard";
import { GuideHomeCards } from "@/components/guide/GuideHomeCards";
import { QuickActions } from "@/components/home/QuickActions";
import { NinoGuidanceSection } from "@/components/home/NinoGuidanceSection";
import { NinoFezCard } from "@/components/home/NinoFezCard";
import { todayISO } from "@/lib/engine/facts";
import { EmotionalCheckinCard } from "@/components/home/EmotionalCheckinCard";
import { PrevisaoFechamentoCard } from "@/components/home/PrevisaoFechamentoCard";
import { ProximosCompromissosCard } from "@/components/home/ProximosCompromissosCard";
import { ResumoPeriodoCard } from "@/components/home/ResumoPeriodoCard";
import { HeatmapSemanalCard } from "@/components/home/HeatmapSemanalCard";
import { HomeTicketCard } from "@/components/home/HomeTicketCard";
import { HomeCausasCard } from "@/components/home/HomeCausasCard";
import { useCategoryWeekdayHeatmap } from "@/lib/hooks/useCategoryWeekdayHeatmap";

import { formatPeriodLabel, getPeriod, resolvePeriodRange, setPeriod as savePeriod, type PeriodKind as Period } from "@/lib/ui/periodStore";
import { useFinancialSnapshot } from "@/lib/hooks/useFinancialSnapshot";
import { toHomeDiagnosisView, useNinoHomeContext } from "@/lib/nino/diagnosis";
import { useNinoPriorities } from "@/lib/nino/priorities";

export default function Index() {
  const initial = useRef(getPeriod()).current;
  const [period, setPeriod] = useState<Period>(initial.period);
  const [customStart, setCustomStart] = useState(initial.customStart);
  const [customEnd, setCustomEnd] = useState(initial.customEnd);

  useEffect(() => {
    savePeriod({ period, customStart, customEnd });
  }, [period, customStart, customEnd]);

  const { data: accounts } = useAccounts();

  const periodRange = useMemo(() => {
    return resolvePeriodRange({ period, customStart, customEnd });
  }, [period, customStart, customEnd]);

  const snapshot = useFinancialSnapshot(periodRange);
  const bankGap = useBankBalanceGap();
  const { data: snap, loading, criticalError: snapshotError, completeness, availability } = snapshot;
  const priorities = useNinoPriorities();
  // O recálculo pesado do diagnóstico só roda quando a fila não tem o que mostrar.
  const feedEmpty = priorities.isError || (priorities.isFetched && !(priorities.data?.length));
  const homeIntelligence = useNinoHomeContext({ enabled: feedEmpty });
  const diagnosisContext = homeIntelligence.data?.context ?? null;
  const homeDiagnosis = useMemo(
    () => diagnosisContext ? toHomeDiagnosisView(diagnosisContext) : null,
    [diagnosisContext],
  );
  const heatmap = useCategoryWeekdayHeatmap();

  const hasAccount = (accounts ?? []).length > 0;
  const heroLabel = "Disponível hoje";
  // Período que já terminou: o card de cima mostra como ele fechou, não a posição de hoje.
  const bridge = snap?.cashBridge ?? null;
  const pastPeriod = periodRange.end < todayISO() && bridge && bridge.confirmedClosingCash != null
    ? { endLabel: `${periodRange.end.slice(8, 10)}/${periodRange.end.slice(5, 7)}`, closingCash: bridge.confirmedClosingCash, openingCash: bridge.openingCash }
    : null;

  return (
    <div className="mx-auto w-full max-w-[720px] space-y-4 pb-16 [scroll-padding-bottom:8rem]" data-surface="home">
      <HomeHeader />

      <GuideHomeCards />

      <PeriodPicker
        period={period}
        customStart={customStart}
        customEnd={customEnd}
        setPeriod={setPeriod}
        setCustomStart={setCustomStart}
        setCustomEnd={setCustomEnd}
        rangeStart={periodRange.start}
        rangeEnd={periodRange.end}
      />

      {snapshot.freshness === "stale_recomputing" ? (
        <p className="-mt-2 text-[11px] font-medium text-muted-foreground" aria-live="polite">Atualizando seus números recentes…</p>
      ) : null}

      <HeroDisponivelCard
        bankGap={bankGap.data ?? null}
        available={snap?.availableToday ?? 0}
        periodLabel={heroLabel}
        confirmedFutureInflows={availability.projection === "available" ? snap?.projection.confirmedFutureInflows ?? 0 : 0}
        estimatedFixedInflows={availability.projection === "available" ? snap?.projection.estimatedFixedInflows ?? 0 : 0}
        estimatedIncomeEvents={availability.projection === "available" ? snap?.projection.estimatedIncomeEvents ?? [] : []}
        upcomingCommitments={availability.projection === "available" ? snap?.projection.upcomingConfirmedCommitments ?? 0 : 0}
        cardDueThisMonth={availability.cardExposure === "available" ? snap?.projection.cardDueThisMonth ?? 0 : 0}
        projectedEndBalance={availability.projection === "available" ? snap?.projection.projectedEndBalance ?? 0 : 0}
        freeAfterKnownCommitments={availability.projection === "available" ? snap?.projection.freeAfterKnownCommitments ?? null : null}
        pastPeriod={pastPeriod}
        loading={loading}
        hasAccount={hasAccount}
        error={snapshotError}
        partial={completeness === "partial"}
        onRetry={() => void (snapshotError ? snapshot.refetchCritical() : snapshot.refetchMissing())}
      />

      <QuickActions />

      <NinoGuidanceSection
        diagnosis={homeDiagnosis}
        context={diagnosisContext}
        nextStep={homeIntelligence.data?.nextStep ?? null}
        priorities={priorities.data ?? null}
        loading={priorities.isLoading || (feedEmpty && homeIntelligence.isLoading)}
        error={homeIntelligence.error}
        retrying={homeIntelligence.isFetching}
        onRetry={() => void homeIntelligence.refetch()}
      />

      <NinoFezCard />

      <ResumoPeriodoCard
        cashBridge={snap?.cashBridge ?? null}
        periodStart={periodRange.start}
        periodEnd={periodRange.end}
        loading={loading}
      />

      <RitmoUnificadoCard
        periodLabel={formatPeriodLabel(periodRange.start, periodRange.end)}
        rhythm={snap?.rhythm ?? null}
        projection={snap?.projection ?? null}
        loading={loading}
        partial={completeness === "partial"}
        error={availability.rhythm === "unavailable" ? snapshotError : null}
        onRetry={() => void snapshot.refetchCritical()}
      />

      <HomeCausasCard causes={snap?.causes} />

      <HomeTicketCard />

      <HeatmapSemanalCard data={heatmap.data} loading={heatmap.isLoading} />

      {/* Previsão de fechamento é do mês corrente: num período que já terminou só confundiria. */}
      {pastPeriod ? null : (
        <PrevisaoFechamentoCard
          projection={snap?.projection ?? null}
          availability={availability.projection}
          loading={loading}
        />
      )}

      <ProximosCompromissosCard
        commitments={snap?.commitmentAgenda.items ?? []}
        availability={availability.projection}
        loading={loading}
      />

      <EmotionalCheckinCard month={periodRange.end.slice(0, 7)} />
    </div>
  );
}
