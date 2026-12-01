import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const undoMock = vi.fn();
const rows = [
  { id: "category:1", at: new Date(Date.now() - 3600_000).toISOString(), origin: "background", action_kind: "background.categorize", label: "Padaria Real → Alimentação", amount: 23.5, status: "executed", can_undo: true, entity_ref: { id: "tx1" } },
  { id: "action:2", at: new Date(Date.now() - 7200_000).toISOString(), origin: "proactive", action_kind: "debt.pay", label: "Parcela do crediário", amount: 1316.16, status: "executed", can_undo: false, entity_ref: null },
];

vi.mock("@/lib/nino/useNinoActivity", () => ({
  useNinoActivity: () => ({ data: rows, isLoading: false, isError: false, enabledForUser: true, flagLoading: false }),
  useUndoActivity: () => ({ mutateAsync: undoMock, isPending: false }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import NinoFez from "@/pages/NinoFez";
import { NinoFezCard } from "@/components/home/NinoFezCard";

describe("tela O que o Nino fez (render real)", () => {
  beforeEach(() => undoMock.mockReset());
  it("mostra as ações, o valor e o desfazer só onde vale", async () => {
    render(<MemoryRouter><NinoFez /></MemoryRouter>);
    expect(screen.getByRole("heading", { name: "O que o Nino fez" })).toBeTruthy();
    expect(screen.getByText("Categorizou um gasto")).toBeTruthy();
    expect(screen.getByText("Registrou o pagamento de uma parcela")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Desfazer" })).toHaveLength(1);
    expect(screen.getByText(/pagamento não se desfaz por aqui/)).toBeTruthy();
    undoMock.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: "Desfazer" }));
    await waitFor(() => expect(undoMock).toHaveBeenCalledWith("category:1"));
  });
  it("filtro 'Com você' esconde o que o Nino fez sozinho", () => {
    render(<MemoryRouter><NinoFez /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Com você" }));
    expect(screen.queryByText("Categorizou um gasto")).toBeNull();
    expect(screen.getByText("Registrou o pagamento de uma parcela")).toBeTruthy();
  });
  it("cartão da Home resume as últimas 24 h e leva para a tela", () => {
    render(<MemoryRouter><NinoFezCard /></MemoryRouter>);
    expect(screen.getByText("O Nino fez 2 coisas nas últimas 24 h")).toBeTruthy();
    expect(screen.getByText("1 sozinho, 1 com a sua confirmação")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Ver e desfazer se precisar" }).getAttribute("href")).toBe("/app/nino-fez");
  });
});
