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

  const capture = (statusFor: (path: string, body: Record<string, string>) => number) => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).replace("https://waha.test", "");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
      calls.push([path, body.presence, body.chatId].filter(Boolean).join(" "));
      return new Response("{}", { status: statusFor(path, body) });
    }) as typeof fetch);
    return calls;
  };

  it("fica online antes e manda digitando para as duas formas da conversa", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    const calls = capture(() => 201);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await sendTypingPresence("+5511999998888", "start", "123456789012@lid");
    expect(calls).toEqual([
      "/api/default/presence online",
      "/api/default/presence typing 123456789012@lid",
      "/api/default/presence typing 5511999998888@c.us",
    ]);
    const line = String(log.mock.calls[0][0]);
    expect(line).toContain("\"event\":\"typing_presence\"");
    expect(line).toContain("\"online\":201");
    expect(line).not.toContain("5511999998888");
  });

  it("ao terminar manda pausa, sem mexer no online", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    const calls = capture(() => 201);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await sendTypingPresence("+5511999998888", "stop", "123456789012@lid");
    expect(calls).toEqual([
      "/api/default/presence paused 123456789012@lid",
      "/api/default/presence paused 5511999998888@c.us",
    ]);
  });

  it("sem a rota de presença, usa a rota antiga", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    const calls = capture((path) => (path.endsWith("/presence") ? 404 : 201));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await sendTypingPresence("+5511999998888", "start");
    expect(calls).toEqual([
      "/api/default/presence online",
      "/api/default/presence typing 5511999998888@c.us",
      "/api/startTyping 5511999998888@c.us",
    ]);
  });

  it("quando tudo falha, registra a falha sem telefone", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    capture(() => 500);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await sendTypingPresence("+5511999998888", "start", "123456789012@lid");
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain("typing_presence_failed");
    expect(line).not.toContain("5511999998888");
  });

  it("erro de rede nunca derruba o turno", async () => {
    primeWahaConfig({ api_url: "https://waha.test", api_key: "k", session_name: "default" });
    vi.spyOn(globalThis, "fetch").mockImplementation(vi.fn(async () => { throw new TypeError("network"); }) as typeof fetch);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(sendTypingPresence("+5511999998888", "start", "123456789012@lid")).resolves.toBeUndefined();
  });
});
