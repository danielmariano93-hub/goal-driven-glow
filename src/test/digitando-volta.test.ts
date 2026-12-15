import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { classifyInbound } from "../../supabase/functions/_shared/messaging/wahaInbound";

// waha.ts lê o ambiente do Deno ao carregar; aqui só um ambiente vazio.
vi.stubGlobal("Deno", { env: { get: () => undefined } });
type Waha = typeof import("../../supabase/functions/_shared/messaging/waha");
let primeWahaConfig: Waha["primeWahaConfig"];
let sendTypingPresence: Waha["sendTypingPresence"];
let typingChatIds: Waha["typingChatIds"];
beforeAll(async () => {
  ({ primeWahaConfig, sendTypingPresence, typingChatIds } = await import("../../supabase/functions/_shared/messaging/waha"));
});

const SESSION = "default";
const base = (payload: unknown) => ({ event: "message", session: SESSION, payload });

describe("digitando...: conversa certa", () => {
  it("guarda a conversa @lid de quem escreveu", () => {
    const r = classifyInbound(base({
      id: "m1",
      from: "123456789012@lid",
      key: { id: "m1", remoteJid: "123456789012@lid", remoteJidAlt: "5511999998888@s.whatsapp.net" },
      body: "oi",
    }), SESSION);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.chat_id).toBe("123456789012@lid");
  });

  it("guarda a conversa @lid também quando o telefone vem resolvido de fora", () => {
    const r = classifyInbound(base({
      id: "m2",
      from: "123456789012@lid",
      key: { id: "m2", remoteJid: "123456789012@lid" },
      body: "oi",
    }), SESSION, { resolvedPhone: "5511999998888" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.chat_id).toBe("123456789012@lid");
  });

  it("sem @lid não inventa conversa", () => {
    const r = classifyInbound(base({
      id: "m3", from: "5511999998888@c.us", body: "oi",
    }), SESSION);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.chat_id).toBeUndefined();
  });

  it("tenta @lid primeiro e telefone depois", () => {
    expect(typingChatIds("+5511999998888", "123456789012@lid"))
      .toEqual(["123456789012@lid", "5511999998888@c.us"]);
    expect(typingChatIds("+5511999998888")).toEqual(["5511999998888@c.us"]);
    expect(typingChatIds("+5511999998888", "abc@lid; drop")).toEqual(["5511999998888@c.us"]);
    expect(typingChatIds("+5511999998888", "5511999998888@c.us")).toEqual(["5511999998888@c.us"]);
  });
});

describe("digitando...: envio", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("manda para a conversa @lid e para na primeira que dá certo", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`${url} ${JSON.parse(String(init.body)).chatId}`);
      return new Response("{}", { status: 201 });
    }));
    await sendTypingPresence("+5511999998888", "start", "123456789012@lid");
    expect(calls).toEqual(["https://waha.test/api/startTyping 123456789012@lid"]);
  });

  it("se a conversa @lid falha, tenta o telefone e registra a falha", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(vi.fn(async (_url: string, init: RequestInit) => {
      const chatId = JSON.parse(String(init.body)).chatId as string;
      calls.push(chatId);
      return new Response("{}", { status: chatId.endsWith("@lid") ? 500 : 201 });
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await sendTypingPresence("+5511999998888", "stop", "123456789012@lid");
    expect(calls).toEqual(["123456789012@lid", "5511999998888@c.us"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("typing_presence_failed");
    expect(String(warn.mock.calls[0][0])).not.toContain("5511999998888");
    warn.mockRestore();
  });

  it("erro de rede nunca derruba o turno", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    vi.spyOn(globalThis, "fetch").mockImplementation(vi.fn(async () => { throw new TypeError("network"); }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(sendTypingPresence("+5511999998888", "start", "123456789012@lid")).resolves.toBeUndefined();
    warn.mockRestore();
  });
});
