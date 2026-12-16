// Rodada de 16/12: cerca de 1 em 5 respostas sintéticas terminava oferecendo algo que o Nino não faz
// ("Quer que eu registre um lembrete diário desse limite?", "Quer que eu agende o débito automático?").
// A pergunta sai; o resto da resposta fica.
import { describe, expect, it } from "vitest";
import { dropUnsupportedOffer } from "../../supabase/functions/_shared/agent/v3/ConversationalComposerV3";

const body = "🎯 *Mercado*: cabe até *R$ 18,00* por dia até o dia 31.\n\n💡 Separe a compra grande da semana.";

describe("oferta de ação que o Nino não executa", () => {
  it.each([
    "Quer que eu registre um lembrete diário desse limite?",
    "Quer que eu monte um lembrete diário com esse valor?",
    "Quer que eu crie um lembrete mensal para esse aporte?",
    "Quer que eu agende o débito automático de R$ 1.153,85 no dia da sua entrada?",
    "Quer que eu te ajude a programar esse aporte automático no dia da entrada?",
    "Quer que eu registre um alerta diário para acompanhar esse ritmo?",
    "Quer que eu te lembre todo dia desse valor?",
  ])("tira a pergunta final: %s", (offer) => {
    const out = dropUnsupportedOffer(`${body}\n\n${offer}`);
    expect(out.removed).toBe(true);
    expect(out.text).toBe(body);
  });

  it.each([
    "Quer que eu compare com o mês passado?",
    "Quer que eu calcule o próximo passo para a meta de Mercado?",
    "Quer que eu detalhe como programar esse débito automático no seu banco?",
    "Quer que eu simule quanto sobraria cortando 10%?",
  ])("mantém oferta que o Nino faz: %s", (offer) => {
    const text = `${body}\n\n${offer}`;
    expect(dropUnsupportedOffer(text)).toEqual({ text, removed: false });
  });

  it("não mexe em menção a lembrete fora da pergunta final", () => {
    const text = "Seu lembrete da fatura sai dia 5.\n\nQuer que eu compare com o mês passado?";
    expect(dropUnsupportedOffer(text).removed).toBe(false);
  });

  it("não apaga a resposta inteira quando ela é só a oferta", () => {
    const text = "Quer que eu crie um lembrete diário?";
    expect(dropUnsupportedOffer(text)).toEqual({ text, removed: false });
  });
});
