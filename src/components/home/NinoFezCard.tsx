import { useMemo } from "react";
import { Link } from "react-router-dom";
import { ListChecks } from "@phosphor-icons/react";
import { recentSummary } from "@/lib/nino/activityFeed";
import { useNinoActivity } from "@/lib/nino/useNinoActivity";

/** Só aparece quando o Nino fez algo nas últimas 24 h (e a pessoa está no piloto). Sem nada novo, a Home não muda. */
export function NinoFezCard() {
  const feed = useNinoActivity(2);
  const summary = useMemo(() => recentSummary(feed.data ?? [], new Date()), [feed.data]);
  if (!feed.enabledForUser || !summary) return null;
  const word = summary.total === 1 ? "coisa" : "coisas";
  const split = [summary.alone ? `${summary.alone} sozinho` : null, summary.asked ? `${summary.asked} com a sua confirmação` : null].filter(Boolean).join(", ");
  const rest = summary.total - summary.preview.length;
  return (
    <section className="surface-card space-y-3 p-4" aria-label="O que o Nino fez">
      <div className="flex items-center gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-secondary text-primary" aria-hidden="true">
          <ListChecks size={20} weight="bold" />
        </span>
        <div className="min-w-0">
          <p className="text-[15px] font-bold">O Nino fez {summary.total} {word} nas últimas 24 h</p>
          <p className="text-xs text-muted-foreground">{split}</p>
        </div>
      </div>
      <div className="space-y-1.5 rounded-xl bg-background px-3 py-2.5">
        {summary.preview.map((item) => <p key={item.id} className="truncate text-[13px]">{item.detail}</p>)}
        {rest > 0 && <p className="text-[13px] text-muted-foreground">+{rest} {rest === 1 ? "outra" : "outras"}</p>}
      </div>
      <Link to="/app/nino-fez" className="flex min-h-11 items-center justify-center rounded-full bg-primary text-sm font-semibold text-primary-foreground">
        Ver e desfazer se precisar
      </Link>
    </section>
  );
}
