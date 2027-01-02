// Rodada de 02/01/2027: o texto composto chegou com "\n\n" escrito (barra e n), e não com quebras de linha.
import { describe, expect, it } from "vitest";
import { unescapeLiteralBreaks } from "../../supabase/functions/_shared/agent/v3/ConversationalComposerV3";

describe("quebra de linha escapada vira quebra de verdade", () => {
  it("troca barra-n por quebra de linha", () => {
    expect(unescapeLiteralBreaks("Próximo passo.\\n\\nIsso vem primeiro.")).toBe("Próximo passo.\n\nIsso vem primeiro.");
    expect(unescapeLiteralBreaks("a\\r\\nb")).toBe("a\nb");
  });
  it("texto normal fica igual", () => {
    expect(unescapeLiteralBreaks("R$ 1.500,00 por mês.\nQuer que eu detalhe?")).toBe("R$ 1.500,00 por mês.\nQuer que eu detalhe?");
  });
});
