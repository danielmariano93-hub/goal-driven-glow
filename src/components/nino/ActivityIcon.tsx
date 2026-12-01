import { Tag, ChatCircleText, Wallet, CalendarCheck, ArrowCounterClockwise } from "@phosphor-icons/react";
import type { ActivityIcon as Kind } from "@/lib/nino/activityFeed";

const STYLES: Record<Kind, string> = {
  category: "bg-secondary text-primary",
  chat: "bg-success/10 text-success",
  money: "bg-warning/15 text-[hsl(30_100%_28%)]",
  plan: "bg-warning/15 text-[hsl(30_100%_28%)]",
};

export function ActivityIcon({ kind, undone }: { kind: Kind; undone?: boolean }) {
  const cls = undone ? "bg-muted text-muted-foreground" : STYLES[kind];
  const Icon = undone ? ArrowCounterClockwise : kind === "category" ? Tag : kind === "chat" ? ChatCircleText : kind === "plan" ? CalendarCheck : Wallet;
  return (
    <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl ${cls}`} aria-hidden="true">
      <Icon size={18} weight="bold" />
    </span>
  );
}
