import { useMemo, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { CaretLeft, SpinnerGap } from "@phosphor-icons/react";
import { toast } from "sonner";
import { formatBRL } from "@/lib/engine/facts";
import { groupActivity, undoErrorMessage, type ActivityFilter } from "@/lib/nino/activityFeed";
import { useNinoActivity, useUndoActivity } from "@/lib/nino/useNinoActivity";
import { ActivityIcon } from "@/components/nino/ActivityIcon";

const FILTERS: Array<{ id: ActivityFilter; label: string }> = [
  { id: "all", label: "Tudo" },
  { id: "alone", label: "Sozinho" },
  { id: "asked", label: "Com você" },
];

export default function NinoFez() {
  const navigate = useNavigate();
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const feed = useNinoActivity();
  const undo = useUndoActivity();
  const groups = useMemo(() => groupActivity(feed.data ?? [], new Date(), filter), [feed.data, filter]);

  if (!feed.flagLoading && !feed.enabledForUser) return <Navigate to="/app" replace />;

  const onUndo = async (id: string) => {
    const result = await undo.mutateAsync(id);
    if (result.ok) toast.success(id.startsWith("category:") ? "Desfeito. A categoria voltou a ficar em aberto." : "Desfeito.");
    else toast.error(undoErrorMessage(result.error));
  };

  return (
    <div className="space-y-4 pt-2 pb-6">
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => navigate(-1)} aria-label="Voltar"
          className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-border bg-card">
          <CaretLeft size={20} weight="bold" />
        </button>
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight">O que o Nino fez</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">Tudo o que ele fez por você. Dá para desfazer em até 24 h.</p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Filtrar">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" onClick={() => setFilter(f.id)} aria-pressed={filter === f.id}
            className={`min-h-9 rounded-full border px-3.5 text-[13px] font-semibold ${filter === f.id ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-foreground"}`}>
            {f.label}
          </button>
        ))}
      </div>

      {feed.isLoading || feed.flagLoading ? (
        <div className="grid place-items-center py-10"><SpinnerGap className="animate-spin text-muted-foreground" size={22} /></div>
      ) : feed.isError ? (
        <div className="surface-card p-6 text-center text-sm text-muted-foreground">Não consegui carregar agora. Tente de novo em instantes.</div>
      ) : groups.length === 0 ? (
        <div className="surface-card p-8 text-center">
          <p className="text-sm font-medium">Nada por aqui ainda</p>
          <p className="mt-1 text-xs text-muted-foreground">Quando o Nino categorizar, registrar ou prever algo por você, aparece aqui.</p>
        </div>
      ) : (
        groups.map((group) => (
          <section key={group.day} className="space-y-2" aria-label={group.label}>
            <p className="text-xs font-semibold text-muted-foreground">{group.label}</p>
            <div className="surface-card divide-y divide-border overflow-hidden">
              {group.items.map((item) => (
                <div key={item.id} className="flex items-start gap-3 px-3.5 py-3.5">
                  <ActivityIcon kind={item.icon} undone={item.undone} />
                  <div className="min-w-0 flex-1">
                    <p className={`text-sm font-semibold leading-snug ${item.undone ? "text-muted-foreground line-through" : ""}`}>{item.title}</p>
                    <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{item.detail}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground">{item.meta}</p>
                    {item.pickCategoryTxId && (
                      <Link to={`/app/lancamentos/${item.pickCategoryTxId}`} className="mt-2 inline-flex min-h-9 items-center rounded-full bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground">
                        Escolher a categoria
                      </Link>
                    )}
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    {item.amount != null && <span className={`whitespace-nowrap text-[13px] font-semibold ${item.undone ? "text-muted-foreground" : ""}`}>{formatBRL(item.amount)}</span>}
                    {item.canUndo && (
                      <button type="button" disabled={undo.isPending} onClick={() => onUndo(item.id)}
                        className="inline-flex min-h-8 items-center rounded-full border border-primary/25 bg-secondary px-3 text-xs font-semibold text-primary disabled:opacity-60">
                        Desfazer
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))
      )}
      <p className="pt-1 text-center text-[11px] text-muted-foreground">Pagamentos e aportes nunca são feitos sozinhos: o Nino sempre pergunta antes.</p>
    </div>
  );
}
