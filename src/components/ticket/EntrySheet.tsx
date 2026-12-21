import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { parseMoney } from "@/lib/mapa/questions";
import { useAddBenefitEntry, useEditBenefitEntry, type BenefitEntryRow } from "@/lib/db/benefitWallet";
import { CREDIT_MATCH_DAYS, cycleBounds, daysBetween, type BenefitKind } from "@/lib/engine/benefitWallet";

export type Mode = "reading" | "spend" | "credit";

const TABS: Array<{ id: Mode; label: string }> = [
  { id: "reading", label: "Saldo agora" },
  { id: "spend", label: "Gastei" },
  { id: "credit", label: "Entrou crédito" },
];
const KIND: Record<Mode, BenefitKind> = { reading: "balance_reading", spend: "spend", credit: "credit" };
const QUESTION: Record<Mode, string> = {
  reading: "Quanto tem no Ticket agora?",
  spend: "Quanto você gastou?",
  credit: "Qual foi o valor do crédito?",
};

const MODE_OF: Partial<Record<BenefitKind, Mode>> = { balance_reading: "reading", spend: "spend", credit: "credit" };
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/** Competência do crédito escolhida na tela: deixar o Nino deduzir, ou dizer de qual ciclo ele é. */
export type CreditCycleChoice = "auto" | "current" | "next" | "extra";

/** Opções de ciclo para um crédito que entrou em `date` (com o dia previsto da recarga `creditDay`). */
export function creditCycleOptions(creditDay: number, date: string): Array<{ id: CreditCycleChoice; label: string; reference_on: string | null }> {
  const b = cycleBounds(creditDay, date);
  const nearNominal = Math.min(Math.abs(daysBetween(date, b.start)), Math.abs(daysBetween(date, b.next))) <= CREDIT_MATCH_DAYS;
  const opts: Array<{ id: CreditCycleChoice; label: string; reference_on: string | null }> = [
    { id: "auto", label: "O Nino decide pela data", reference_on: null },
    { id: "current", label: `Ciclo que começou em ${dm(b.start)}`, reference_on: b.start },
    { id: "next", label: `Próximo ciclo, de ${dm(b.next)} (entrou antes)`, reference_on: b.next },
  ];
  if (!nearNominal) opts.push({ id: "extra", label: "Crédito extra, não é a recarga", reference_on: date });
  return opts;
}

/** Só estes tipos podem ser corrigidos na tela (o ajuste é um acerto do próprio cálculo). */
export const isEditableBenefitEntry = (e: { kind: BenefitKind }) => e.kind in MODE_OF;

/**
 * Registro rápido: um campo para o saldo, valor + lugar para o gasto, valor para o crédito.
 * Com `entry`, vira a correção desse lançamento (valor, dia e lugar; o tipo não muda).
 */
export function EntrySheet({ open, onOpenChange, walletId, today, entry = null, initialMode = "reading", creditDay = null }: { open: boolean; onOpenChange: (v: boolean) => void; walletId: string; today: string; entry?: BenefitEntryRow | null; initialMode?: Mode; creditDay?: number | null }) {
  const [mode, setMode] = useState<Mode>("reading");
  const [amount, setAmount] = useState("");
  const [merchant, setMerchant] = useState("");
  const [date, setDate] = useState(today);
  const [cycleChoice, setCycleChoice] = useState<CreditCycleChoice>("auto");
  const cycleOpts = mode === "credit" && creditDay ? creditCycleOptions(creditDay, date) : [];
  const chosenRef = cycleOpts.find((o) => o.id === cycleChoice)?.reference_on ?? null;
  const add = useAddBenefitEntry();
  const edit = useEditBenefitEntry(walletId);
  const editing = !!entry;

  useEffect(() => {
    if (!open) return;
    if (entry) {
      setMode(MODE_OF[entry.kind] ?? "spend");
      setAmount(entry.amount.toFixed(2).replace(".", ","));
      setMerchant(entry.merchant ?? "");
      setDate(entry.occurred_on);
      const opts = creditDay ? creditCycleOptions(creditDay, entry.occurred_on) : [];
      setCycleChoice(opts.find((o) => o.id !== "auto" && o.reference_on === (entry.reference_on ?? null))?.id ?? "auto");
    } else {
      setMode(initialMode); setAmount(""); setMerchant(""); setDate(today); setCycleChoice("auto");
    }
  }, [open, entry, today, initialMode, creditDay]);

  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const value = parseMoney(amount);
    if (value === null || value <= 0) return void toast.error("Informe um valor maior que zero.");
    if (date > today) return void toast.error("A data não pode ser no futuro.");
    if (entry) {
      edit.mutate(
        { original: entry, amount: value, occurred_on: date, merchant: mode === "spend" ? merchant : null, ...(mode === "credit" && creditDay ? { reference_on: chosenRef } : {}) },
        {
          onSuccess: () => { toast.success("Lançamento corrigido"); onOpenChange(false); },
          onError: (err) => toast.error(err instanceof Error && err.message === "edit_old_not_removed"
            ? "Salvei a correção, mas não consegui remover o lançamento antigo. Exclua o antigo na lista."
            : "Não consegui salvar agora. Tente de novo."),
        },
      );
      return;
    }
    add.mutate(
      { wallet_id: walletId, kind: KIND[mode], amount: value, occurred_on: date, merchant: mode === "spend" ? merchant : null, reference_on: mode === "credit" ? chosenRef : null },
      {
        onSuccess: () => {
          toast.success(mode === "reading" ? "Saldo atualizado" : mode === "spend" ? "Gasto registrado" : "Crédito registrado");
          setAmount(""); setMerchant(""); setDate(today); onOpenChange(false);
        },
        onError: () => toast.error("Não consegui salvar agora. Tente de novo."),
      },
    );
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="rounded-t-3xl">
        <SheetHeader className="text-left">
          <SheetTitle>{editing ? "Corrigir lançamento" : "Registrar no Ticket"}</SheetTitle>
          <SheetDescription>{editing ? "Ajuste o valor, o dia ou o lugar. O Nino recalcula o ritmo na hora." : "Só o essencial. O Nino recalcula o ritmo e a data em que o saldo acaba."}</SheetDescription>
        </SheetHeader>
        <form onSubmit={submit} className="mt-4 flex flex-col gap-4">
          {!editing && <div role="tablist" className="flex gap-1.5 rounded-2xl bg-muted p-1">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={mode === t.id} onClick={() => setMode(t.id)}
                className={`min-h-11 flex-1 rounded-xl text-sm font-semibold transition-colors ${mode === t.id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"}`}>
                {t.label}
              </button>
            ))}
          </div>}
          <div className="flex flex-col gap-2">
            <label htmlFor="ticket-amount" className="text-sm font-semibold">{QUESTION[mode]}</label>
            <div className="flex items-center gap-2 rounded-2xl border-2 border-primary bg-card px-4 py-3">
              <span className="text-xl font-semibold text-muted-foreground">R$</span>
              <input id="ticket-amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0,00"
                className="min-w-0 flex-1 bg-transparent text-3xl font-bold outline-none" />
            </div>
          </div>
          {mode === "spend" && (
            <div className="flex flex-col gap-2">
              <label htmlFor="ticket-merchant" className="text-sm font-semibold">Onde? (opcional)</label>
              <input id="ticket-merchant" value={merchant} maxLength={80} onChange={(e) => setMerchant(e.target.value)} placeholder="Mercado, restaurante, iFood..."
                className="min-h-11 rounded-xl border border-border bg-card px-3 text-sm" />
            </div>
          )}
          <div className="flex flex-col gap-2">
            <label htmlFor="ticket-date" className="text-sm font-semibold">Quando</label>
            <input id="ticket-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} className="min-h-11 rounded-xl border border-border bg-card px-3 text-sm" />
          </div>
          {cycleOpts.length > 0 && (
            <fieldset className="flex flex-col gap-2" data-testid="ticket-credit-cycle">
              <legend className="text-sm font-semibold">Esse crédito é de qual ciclo?</legend>
              {cycleOpts.map((o) => (
                <label key={o.id} className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border-2 px-3 text-sm ${cycleChoice === o.id ? "border-primary bg-accent" : "border-border"}`}>
                  <input type="radio" name="ticket-credit-cycle" value={o.id} checked={cycleChoice === o.id} onChange={() => setCycleChoice(o.id)} className="accent-[hsl(var(--primary))]" />
                  {o.label}
                </label>
              ))}
              {cycleChoice === "auto" && <p className="text-xs text-muted-foreground">Recarga que cai antes do dia {creditDay} conta para o ciclo seguinte, e o saldo deste ciclo não muda.</p>}
            </fieldset>
          )}
          <button type="submit" disabled={add.isPending || edit.isPending} className="btn-brand min-h-12 disabled:opacity-60">
            {add.isPending || edit.isPending ? "Salvando..." : editing ? "Salvar correção" : mode === "reading" ? "Salvar saldo" : mode === "spend" ? "Salvar gasto" : "Salvar crédito"}
          </button>
        </form>
      </SheetContent>
    </Sheet>
  );
}
