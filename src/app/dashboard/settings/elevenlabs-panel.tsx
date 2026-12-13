"use client";
import { toolNames } from "@/modules/receptionist/names";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Conversation } from "@elevenlabs/react";
import type { ElevenModel } from "@/modules/elevenlabs/models";

type Voice = { id: string; name: string; language: string };
type Session = { callId: string; conversationId?: string };
async function fetchModels(endpoint: string, signal?: AbortSignal): Promise<ElevenModel[]> {
  const response = await fetch(`${endpoint}?resource=models`, { cache: "no-store", signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Modelele ElevenLabs nu au putut fi încărcate.");
  return result.models;
}
export function ElevenLabsPanel({ companyId, available, phoneAvailable, initial }: {
  companyId: string; available: boolean; phoneAvailable: boolean;
  initial: { voiceId: string; llm: string; ready: boolean; phoneConnected: boolean };
}) {
  const router = useRouter();
  const [voiceId, setVoiceId] = useState(initial.voiceId), [llm, setLlm] = useState(initial.llm);
  const [voices, setVoices] = useState<Voice[]>([]), [ready, setReady] = useState(initial.ready);
  const [models, setModels] = useState<ElevenModel[]>([]), [modelsLoading, setModelsLoading] = useState(available);
  const [modelsError, setModelsError] = useState("");
  const [busy, setBusy] = useState(false), [status, setStatus] = useState("disconnected"), [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [messages, setMessages] = useState<{ role: string; text: string }[]>([]);
  const conversation = useRef<Conversation | null>(null), session = useRef<Session | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null), mounted = useRef(true), starting = useRef(false);
  const endpoint = `/api/companies/${companyId}/elevenlabs`;
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    let current = true;
    void fetchModels(endpoint, controller.signal).then((models) => {
      if (current) { setModels(models); setModelsError(""); }
    }).catch((error: unknown) => {
      if (current) setModelsError(error instanceof Error ? error.message : "Modelele nu au putut fi încărcate.");
    }).finally(() => { if (current) setModelsLoading(false); });
    return () => { current = false; controller.abort(); };
  }, [available, endpoint]);
  async function loadModels() {
    setModelsLoading(true); setModelsError("");
    try { setModels(await fetchModels(endpoint)); }
    catch (error) { setModelsError(error instanceof Error ? error.message : "Modelele nu au putut fi încărcate."); }
    finally { setModelsLoading(false); }
  }
  async function request(body: Record<string, unknown>) {
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Operația nu a reușit.");
    return result;
  }
  // The provider transcript can take a few seconds to become final after disconnect.
  async function sync(finished: Session) {
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const result = await request({ action: "finish", ...finished });
        if (result.complete) {
          if (mounted.current) { setNotice("Conversația a fost salvată în istoricul apelurilor."); router.refresh(); }
          return;
        }
      } catch {
        if (attempt === 11) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
    if (mounted.current) setNotice("Transcriptul încă se procesează. Apasă «Actualizează istoricul» în câteva momente.");
  }
  const [lastSession, setLastSession] = useState<Session | null>(null);
  async function stop() { await conversation.current?.endSession(); }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
      void conversation.current?.endSession();
    };
  }, []);
  async function loadVoices() {
    setBusy(true); setError("");
    try {
      const response = await fetch(endpoint, { cache: "no-store" }); const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setVoices(result.voices);
      if (!voiceId && result.voices[0]) { setVoiceId(result.voices[0].id); setReady(false); }
    } catch (error) { setError(error instanceof Error ? error.message : "Vocile nu au putut fi încărcate."); }
    finally { setBusy(false); }
  }
  async function configure() {
    setBusy(true); setError(""); setNotice("");
    try { await request({ action: "configure", voiceId, llm }); setReady(true); setNotice("Agentul în română este pregătit pentru test."); router.refresh(); }
    catch (error) { setError(error instanceof Error ? error.message : "Agentul nu a putut fi configurat."); }
    finally { setBusy(false); }
  }
  async function connect() {
    setBusy(true); setError("");
    try { const result = await request({ action: "connect" }); setNotice(`Pam răspunde pe ${result.phoneNumber}.`); router.refresh(); }
    catch (error) { setError(error instanceof Error ? error.message : "Telefonul nu a putut fi conectat."); }
    finally { setBusy(false); }
  }
  async function disconnect() {
    setBusy(true); setError(""); setNotice("");
    try { await request({ action: "disconnect" }); setNotice("Recepția telefonică a fost dezactivată. Poți reconecta numărul oricând."); router.refresh(); }
    catch (error) { setError(error instanceof Error ? error.message : "Recepția nu a putut fi dezactivată."); }
    finally { setBusy(false); }
  }
  async function start() {
    if (starting.current || conversation.current) return;
    starting.current = true; setBusy(true); setError(""); setNotice(""); setMessages([]); setStatus("connecting");
    let created: Session | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microfonul necesită HTTPS sau localhost într-un browser compatibil.");
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
      microphone.getTracks().forEach((track) => track.stop());
      if (!mounted.current) return;
      const result = await request({ action: "start", settings: ready ? undefined : { voiceId, llm } });
      if (mounted.current) setReady(true);
      created = { callId: result.callId }; session.current = created;
      if (!mounted.current) { session.current = null; void sync(created); return; }
      const { Conversation } = await import("@elevenlabs/react");
      const active = await Conversation.startSession({ conversationToken: result.token, connectionType: "webrtc", userId: result.userId,
        onConversationCreated: (active) => { conversation.current = active; },
        onConnect: ({ conversationId }) => { if (session.current) session.current.conversationId = conversationId; },
        onStatusChange: ({ status }) => { if (mounted.current) setStatus(status); },
        onModeChange: ({ mode }) => { if (mounted.current) setSpeaking(mode === "speaking"); },
        onMessage: ({ role, message }) => { if (mounted.current) setMessages((items) => [...items.slice(-49), { role, text: message }]); },
        onError: () => { if (mounted.current) setError("Conexiunea vocală a întâmpinat o eroare. Verifică microfonul și conexiunea."); },
        onDisconnect: () => {
          if (timer.current) clearTimeout(timer.current);
          conversation.current = null;
          const finished = session.current; session.current = null;
          if (finished) { if (mounted.current) setLastSession(finished); void sync(finished); }
        },
        clientTools: Object.fromEntries(toolNames.map((name) => [name, async (args: unknown) => {
          const current = session.current;
          if (!current?.conversationId) return JSON.stringify({ ok: false, error: "call_not_connected" });
          try { return JSON.stringify(await request({ action: "tool", ...current, name, arguments: args, invocationId: crypto.randomUUID() })); }
          catch { return JSON.stringify({ ok: false, error: "tool_unavailable", instruction: "Nu confirma salvarea; solicitarea nu a fost salvată." }); }
        }])),
      });
      if (!mounted.current) { await active.endSession(); return; }
      if (!active.isOpen()) return;
      conversation.current = active;
      if (session.current) session.current.conversationId = active.getId();
      timer.current = setTimeout(() => { void active.endSession(); }, result.maxSeconds * 1000);
    } catch (error) {
      await conversation.current?.endSession().catch(() => undefined); conversation.current = null;
      if (created && session.current) { session.current = null; if (mounted.current) setLastSession(created); void sync(created); }
      if (mounted.current) { setStatus("disconnected"); setError(error instanceof Error && error.name === "NotAllowedError"
        ? "Permite accesul la microfon pentru testul vocal." : error instanceof Error ? error.message : "Testul nu a putut fi pornit."); }
    } finally { starting.current = false; if (mounted.current) setBusy(false); }
  }
  const active = status !== "disconnected";
  const selectedModel = models.find((model) => model.id === llm);
  const modelAvailable = Boolean(selectedModel) && !modelsLoading && !modelsError;
  return <section className="card mb-8 border border-primary/25 bg-base-100 shadow-sm" aria-labelledby="eleven-title">
    <div className="card-body gap-5 p-5 sm:p-7">
      <div><h2 id="eleven-title" className="text-xl font-semibold">Vorbește cu Pam în română</h2>
        <p className="mt-2 text-sm text-base-content/65">Alege vocea ElevenLabs și testează recepția folosind microfonul. Salvează mai întâi informațiile firmei din formularul de mai jos.</p></div>
      <p className="text-sm font-medium">Testul vocal poate crea și modifica programări reale în calendarul firmei.</p>
      {!available && <p className="text-sm">Testul devine disponibil după configurarea cheii ElevenLabs pe server.</p>}
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid min-w-48 flex-1 gap-2 text-sm">Voce
          {voices.length ? <select className="select w-full" value={voiceId} onChange={(event) => { setVoiceId(event.target.value); setReady(false); }} disabled={busy || active}>
            {!voices.some((voice) => voice.id === voiceId) && voiceId && <option value={voiceId}>{voiceId}</option>}
            {voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.name} · {voice.language}</option>)}
          </select> : <input className="input w-full" value={voiceId} onChange={(event) => { setVoiceId(event.target.value); setReady(false); }} placeholder="ID voce ElevenLabs" disabled={busy || active} />}
        </label>
        <button className="btn btn-outline" onClick={loadVoices} disabled={!available || busy || active}>Încarcă vocile</button>
        <label className="grid gap-2 text-sm">Model conversațional<select className="select" value={llm} onChange={(event) => { setLlm(event.target.value); setReady(false); }} disabled={!available || busy || active || modelsLoading || Boolean(modelsError) || !models.length}>
          <option value="" disabled>{modelsLoading ? "Se încarcă modelele…" : "Alege un model"}</option>
          {llm && !selectedModel && <option value={llm} disabled>{llm}{modelsLoading ? "" : " · indisponibil"}</option>}
          {models.map((model) => <option key={model.id} value={model.id}>{model.id}{model.deprecated ? " · în retragere" : ""}</option>)}
        </select></label>
        <button className="btn btn-ghost" onClick={loadModels} disabled={!available || busy || active || modelsLoading}>Actualizează modelele</button>
        <button className="btn btn-outline" onClick={configure} disabled={!available || !voiceId || !modelAvailable || busy || active}>{ready ? "Actualizează agentul" : "Configurează agentul"}</button>
      </div>
      {modelsError && <p className="alert alert-error text-sm" role="alert">{modelsError} Apasă «Actualizează modelele» pentru a încerca din nou.</p>}
      {!modelsLoading && !modelsError && available && !models.length && <p className="text-sm" role="status">ElevenLabs nu a returnat modele disponibile pentru acest cont.</p>}
      {available && !modelsLoading && !modelsError && llm && !selectedModel && <p className="text-sm" role="status">Modelul salvat nu mai apare în ElevenLabs. Alege un model disponibil și actualizează agentul.</p>}
      {selectedModel?.deprecated && <p className="text-sm text-base-content/65">ElevenLabs marchează acest model pentru retragere.{selectedModel.replacementModel && ` Înlocuitorul indicat: ${selectedModel.replacementModel}.`}</p>}
      <div className="flex flex-wrap items-center gap-3 border-t border-base-300 pt-5">
        {active ? <button className="btn btn-error" onClick={() => { void stop(); }} disabled={status === "connecting"}>Încheie conversația</button>
          : <button className="btn btn-primary" onClick={start} disabled={!available || !voiceId.trim() || !modelAvailable || busy}>
            {ready ? "Pornește testul vocal" : "Configurează și pornește testul vocal"}
          </button>}
        {!active && available && !ready && <p className="text-sm" role="status">
          {!voiceId.trim() ? "Apasă «Încarcă vocile» și alege o voce." :
            !llm ? "Alege un model conversațional." :
            "La pornire, Pam salvează vocea și modelul alese pentru firmă."}
          {initial.phoneConnected && " Modificările se aplică și recepției telefonice."}
        </p>}
        <p className="text-sm text-base-content/65" role="status">{status === "connecting" ? "Se conectează…" : status === "connected" ? speaking ? "Pam vorbește…" : "Pam te ascultă…" : "Conversația este transcrisă. Testul folosește creditul ElevenLabs."}</p>
      </div>
      {messages.length > 0 && <div className="max-h-64 space-y-3 overflow-y-auto rounded-xl bg-base-200 p-4" aria-label="Conversație în timp real">
        {messages.map((message, index) => <p className="text-sm" key={index}><strong>{message.role === "user" ? "Tu" : "Pam"}:</strong> {message.text}</p>)}
      </div>}
      {error && <p className="alert alert-error text-sm" role="alert">{error}</p>}
      {notice && <p className="text-sm" role="status">{notice}</p>}
      {lastSession && !active && <button className="btn btn-ghost btn-sm self-start" disabled={busy} onClick={() => { if (lastSession) { setBusy(true); void sync(lastSession).finally(() => setBusy(false)); } }}>Actualizează istoricul</button>}
      <div className="flex flex-wrap items-center gap-3 border-t border-base-300 pt-5">
        <button className="btn btn-outline" disabled={!phoneAvailable || !ready || !modelAvailable || busy || active} onClick={connect}>{initial.phoneConnected ? "Actualizează conexiunea telefonică" : "Conectează numărul Twilio"}</button>
        {initial.phoneConnected && <button className="btn btn-outline btn-error" disabled={!available || busy} onClick={disconnect}>Dezactivează recepția</button>}
        {!phoneAvailable && <p className="text-sm text-base-content/60">Telefonul necesită Twilio și un webhook HTTPS configurat. Testul din browser funcționează independent.</p>}
        <LinkToCalls companyId={companyId} />
      </div>
    </div>
  </section>;
}
function LinkToCalls({ companyId }: { companyId: string }) {
  return <a className="link text-sm" href={`/dashboard?company=${companyId}`}>Vezi istoricul apelurilor</a>;
}
