import { describe, expect, it } from "vitest";
import { monthRangeOf } from "@/lib/engine/metrics";

// O servidor (edge) roda em UTC. O mês da Home é o mês civil de São Paulo.
describe("Mês da Home no fuso de São Paulo", () => {
  it("29/11 às 21h20 em SP: novembro inteiro, de 01/11 a 30/11", () => {
    expect(monthRangeOf(new Date("2026-11-29T21:20:00-03:00"))).toEqual({ start: "2026-11-01", end: "2026-11-30" });
  });
  it("30/11 às 22h em SP (já 01/12 em UTC): ainda é novembro", () => {
    expect(monthRangeOf(new Date("2026-11-30T22:00:00-03:00"))).toEqual({ start: "2026-11-01", end: "2026-11-30" });
  });
  it("virada de ano e fevereiro", () => {
    expect(monthRangeOf(new Date("2027-01-01T00:30:00-03:00"))).toEqual({ start: "2027-01-01", end: "2027-01-31" });
    expect(monthRangeOf(new Date("2028-02-10T12:00:00-03:00"))).toEqual({ start: "2028-02-01", end: "2028-02-29" });
  });
});
