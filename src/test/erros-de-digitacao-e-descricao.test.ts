// Rodada diária de 22/12: U02 "me lista os hábios que eu tô aocmpanhando" respondeu metas, e H22 "comprei um
// remédio por 27,50 hoje" falhou com "faltou a descrição" quando a IA não mandou a descrição.
import { describe, expect, it } from "vitest";
import { fixWordTypos, oneEditAway } from "../../supabase/functions/_shared/text/wordTypos";
import { isHabitListQuestion } from "../../supabase/functions/_shared/agent/core/CapabilityRouter";
import { resolveV2DeterministicReadCapability } from "../../supabase/functions/_shared/agent/core/V2DeterministicHumanGate";
import { extractMerchantFromText } from "../../supabase/functions/_shared/agent/tools";

describe("palavra-chave com uma letra errada", () => {
  it("reconhece troca, falta, sobra e inversão de uma letra", () => {
    expect(oneEditAway("habios", "habitos")).toBe(true);
    expect(oneEditAway("inetiro", "inteiro")).toBe(true);
    expect(oneEditAway("habitat", "habitos")).toBe(false);
    expect(fixWordTypos("me lista os habios", ["habito", "habitos"])).toBe("me lista os habitos");
    // Palavra curta fica como está.
    expect(fixWordTypos("tudo", ["todo"], 6)).toBe("tudo");
  });

  it("lista de hábitos com erro de digitação vai para a lista de hábitos, não para metas", () => {
    expect(isHabitListQuestion("me lista os habios que eu to aocmpanhando")).toBe(true);
    expect(isHabitListQuestion("quais habitso eu tenho")).toBe(true);
    expect(resolveV2DeterministicReadCapability("me lista os hábios que eu tô aocmpanhando")?.required_tool).toBe("list_habits");
    // Pedido de criar continua fora da lista.
    expect(isHabitListQuestion("quero criar um habios novo")).toBe(false);
    // Sem a palavra, nada muda.
    expect(isHabitListQuestion("me lista as metas")).toBe(false);
  });
});

describe("descrição tirada da frase quando a IA não manda", () => {
  it("acha o que foi comprado sem 'em/no/na'", () => {
    expect(extractMerchantFromText("comprei um remédio por 27,50 hoje")).toBe("remédio");
    expect(extractMerchantFromText("gastei 27,50 com remédio")).toBe("remédio");
    expect(extractMerchantFromText("comprei pão 8 reais")).toBe("pão");
    expect(extractMerchantFromText("paguei a academia 90")).toBe("academia");
  });

  it("mantém o estabelecimento depois de 'em/no/na' como antes", () => {
    expect(extractMerchantFromText("paguei 30 no uber")).toBe("uber");
    expect(extractMerchantFromText("gasto em 15/08 em adega")).toBe("adega");
  });

  it("não inventa descrição quando a frase não diz o quê", () => {
    expect(extractMerchantFromText("paguei 27,50 hoje")).toBeNull();
    expect(extractMerchantFromText("comprei hoje 40 reais")).toBeNull();
  });
});
