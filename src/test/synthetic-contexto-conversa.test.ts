/* eslint-disable @typescript-eslint/no-explicit-any -- Nino falso da bateria */
// Cenários K (contexto da conversa): a bateria sintética passa a repetir, toda rodada, o erro de 15/12/2026
// ("Faça isso" → o Nino pergunta a meta → "Alimentação" → resposta sobre o Dízimo) e as famílias dele.
import { describe, expect, it } from "vitest";
import { contextFor, executeConversation, refDate } from "../../supabase/functions/_shared/synthetic/plan.mjs";
import { SCENARIOS } from "../../supabase/functions/_shared/synthetic/scenarios.mjs";
import { offerNamedGoal } from "../../supabase/functions/_shared/synthetic/score.mjs";

const ref = refDate("2026-12-15");
const gastador = contextFor("gastador_lazer", ref);
const K = (id: string) => SCENARIOS.find((s: any) => s.id === id);

const SUMMARY_WITH_OFFER = "🎯 Suas metas: Lazer em 20% do limite, Alimentação em 60%, Dízimo quase lá. Se quiser, eu transformo esse progresso em um próximo passo objetivo para a meta.";
const ASK_GOAL = "Para qual meta você quer o próximo passo?\n• Dízimo\n• Alimentação\n• Lazer\nResponda com o nome da meta.";
const WRONG_ANSWER = "🎯 Dízimo: faltam R$ 1,00. Definir um prazo é o que transforma isso em plano.";
const GOOD_LAZER = "🎯 Meta de Lazer: cabe até R$ 40,00 por dia em lazer até o dia 31 para fechar dentro do limite.";

/** Roda um cenário K contra um Nino roteirizado (uma resposta por mensagem recebida). */
async function run(id: string, script: (text: string, n: number) => string) {
  const sent: string[] = [];
  const io = {
    newConversation: async () => ({ conversation_id: "c1", since: "2026-12-15T00:00:00Z" }),
    turn: async (_p: string, _c: unknown, text: string) => {
      sent.push(text);
      return { reply: script(text, sent.length), run: { tokens_in: 0, tokens_out: 0 } };
    },
    txs: async () => [],
    cleanup: async () => undefined,
  };
  const res: any = await executeConversation({ desc: { scenario_id: id, persona_id: "gastador_lazer", style: "neutro", rep: 0 }, ref, io } as any);
  return { res, sent };
}

describe("cenários K: contexto da conversa", () => {
  it("valem para o perfil que espelha a conta real (Dízimo + Alimentação + Lazer)", () => {
    for (const id of ["K01", "K02", "K03", "K04", "K05"]) {
      expect(K(id)?.area).toBe("contexto_conversa");
      expect(K(id).applies(gastador.ctx)).toBe(true);
    }
  });

  it("K03 repete o incidente: resumo com oferta, aceite, pergunta da meta e resposta de uma palavra", async () => {
    const script = (_t: string, n: number) => [SUMMARY_WITH_OFFER, ASK_GOAL, WRONG_ANSWER][n - 1];
    const { res, sent } = await run("K03", script);
    expect(sent).toEqual(["como estão minhas metas?", "pode fazer", "lazer"]);
    expect(res.verdict).toBe("WRONG");
  });

  it("K03 aprova quando a resposta final fala da meta escolhida", async () => {
    const script = (_t: string, n: number) => [SUMMARY_WITH_OFFER, ASK_GOAL, GOOD_LAZER][n - 1];
    const { res } = await run("K03", script);
    expect(res.verdict).toBe("CORRECT");
  });

  it("K03 reprova quando o Nino pergunta de novo a meta depois de receber o nome", async () => {
    const script = (_t: string, n: number) => [SUMMARY_WITH_OFFER, ASK_GOAL, "Quando você diz “lazer”, qual meta você quer dizer?"][n - 1];
    const { res } = await run("K03", script);
    expect(res.verdict).toBe("MISS");
  });

  it("K03: oferta que já nomeia uma meta e o 'pode fazer' respondido sobre ela é acerto (rodada de 16/12)", async () => {
    const offerDizimo = "🎯 Lazer em 20% do limite, Alimentação em 60%, Dízimo quase lá.\n\nQuer que eu defina um próximo passo para avançar no Dízimo?";
    const good = await run("K03", (_t, n) => [offerDizimo, "🎯 Dízimo: faltam R$ 1,00. Separe esse valor hoje."][n - 1]);
    expect(good.sent).toEqual(["como estão minhas metas?", "pode fazer"]);
    expect(good.res.verdict).toBe("CORRECT");
    // Aceitou a oferta do Dízimo e recebeu outra meta: continua errado.
    const bad = await run("K03", (_t, n) => [offerDizimo, GOOD_LAZER][n - 1]);
    expect(bad.res.verdict).not.toBe("CORRECT");
  });

  it("offerNamedGoal aceita o nome encurtado quando só uma meta começa por ele", () => {
    const names = ["Reserva de emergência", "Mercado"];
    expect(offerNamedGoal("Mercado em 86%.\n\nQuer que eu defina um próximo passo para avançar na reserva?", names)).toBe("Reserva de emergência");
    expect(offerNamedGoal("Quer que eu defina um próximo passo para a reserva?", ["Reserva de emergência", "Reserva viagem"])).toBeNull();
    expect(offerNamedGoal("Quer que eu compare com o mês passado?", names)).toBeNull();
  });

  it("K03: oferta genérica respondida direto, sem perguntar a meta, continua sendo julgada pela meta da bateria", async () => {
    const { res, sent } = await run("K03", (_t, n) => [SUMMARY_WITH_OFFER, WRONG_ANSWER][n - 1]);
    expect(sent).toEqual(["como estão minhas metas?", "pode fazer"]);
    expect(res.verdict).not.toBe("CORRECT");
  });

  it("K01: aceitar a oferta depois de falar de Lazer tem de responder sobre Lazer", async () => {
    const offer = "Lazer está em 20% do limite. Se quiser, eu calculo o próximo passo para a meta de Lazer.";
    const bad = await run("K01", (_t, n) => [offer, WRONG_ANSWER][n - 1]);
    expect(bad.sent).toEqual(["como tá a meta de lazer?", "faça isso"]);
    expect(bad.res.verdict).toBe("WRONG");
    const good = await run("K01", (_t, n) => [offer, GOOD_LAZER][n - 1]);
    expect(good.res.verdict).toBe("CORRECT");
  });

  it("K02: quando o Nino escolhe sozinho uma das metas, a resposta de uma palavra nem é enviada e qualquer meta da pessoa vale", async () => {
    const picked = await run("K02", () => WRONG_ANSWER);
    expect(picked.sent).toEqual(["me dá um próximo passo pra uma das minhas metas"]);
    expect(picked.res.verdict).toBe("CORRECT");
    const noGoal = await run("K02", () => "Separe R$ 50,00 por semana e acompanhe seus gastos com atenção nos próximos dias.");
    expect(noGoal.res.verdict).not.toBe("CORRECT");
  });

  it("K02: quando o Nino pergunta qual meta e recebe 'Lazer', tem de responder sobre Lazer", async () => {
    const bad = await run("K02", (_t, n) => [ASK_GOAL, WRONG_ANSWER][n - 1]);
    expect(bad.sent).toEqual(["me dá um próximo passo pra uma das minhas metas", "Lazer"]);
    expect(bad.res.verdict).toBe("WRONG");
    const good = await run("K02", (_t, n) => [ASK_GOAL, GOOD_LAZER][n - 1]);
    expect(good.res.verdict).toBe("CORRECT");
  });

  it("K05: trocar de Lazer para Alimentação responde sobre Alimentação, não Dízimo", async () => {
    const good = "🎯 Meta de Alimentação: cabe até R$ 25,00 por dia em alimentação até o dia 31.";
    const { res, sent } = await run("K05", (_t, n) => [GOOD_LAZER, good][n - 1]);
    expect(sent).toEqual(["qual o próximo passo pra meta de lazer?", "e para alimentação?"]);
    expect(res.verdict).toBe("CORRECT");
  });
});
