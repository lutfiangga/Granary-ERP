"use client";
import { useCallback, useEffect, useState } from "react";
import { Check, LogOut, Plus, Trash2, X } from "lucide-react";
import { whatsappApi } from "@/lib/api";
import { extractApiError } from "@/lib/apiError";
import { IconButton, Input, Select, toast } from "@/components/ui";

interface WaSession {
  id: string;
  status: string;
  number: string | null;
  name: string | null;
  active: boolean;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// Bridge status -> short label. Only the active number runs; the others wait on standby.
const STATUS: Record<string, string> = {
  ready: "Live",
  waiting_for_qr: "Scan QR",
  initializing: "Starting",
  authenticated: "Starting",
  standby: "Standby",
  logging_out: "Logging out",
  error: "Error",
};

function label(s: WaSession) {
  const who = s.number ? `+${s.number}` : "not linked";
  return `${s.id} · ${who}${s.active ? "" : ` · ${STATUS[s.status] ?? s.status}`}`;
}

/**
 * The linked WhatsApp numbers above the chat list: pick the active one, add one (it becomes active and its QR
 * opens), log the active one out or remove it. Available to users with WhatsApp access or admins.
 */
export default function SessionBar({ onChanged, onPair }: { onChanged: () => void; onPair: () => void }) {
  const [sessions, setSessions] = useState<WaSession[]>([]);
  const [adding, setAdding] = useState(false);
  const [newId, setNewId] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSessions((await whatsappApi.listSessions()).data);
    } catch {
      /* the inbox shows the connection problem itself */
    }
  }, []);

  // Statuses change on their own (scanned, logged out from the phone): keep the list fresh.
  useEffect(() => {
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await action();
      toast.success(done);
      await load();
      onChanged();
      return true;
    } catch (e) {
      toast.error(extractApiError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const active = sessions.find((s) => s.active);

  const add = async () => {
    const id = newId.trim().toLowerCase();
    if (!ID_PATTERN.test(id)) {
      toast.error("Use lowercase letters, digits, - or _ (max 32)");
      return;
    }
    const ok = await run(async () => {
      await whatsappApi.createSession(id);
      await whatsappApi.activateSession(id);
    }, `Added ${id}: scan its QR`);
    if (ok) {
      setAdding(false);
      setNewId("");
      onPair();
    }
  };

  if (adding) {
    return (
      <form className="flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <Input autoFocus value={newId} onChange={(e) => setNewId(e.target.value)} maxLength={32}
          placeholder="New number name, e.g. sales" aria-label="New number name" />
        <IconButton size="sm" type="submit" icon={Check} label="Add number" disabled={busy} />
        <IconButton size="sm" icon={X} label="Cancel" onClick={() => { setAdding(false); setNewId(""); }} />
      </form>
    );
  }

  return (
    <div className="flex items-center gap-1">
      <div className="flex-1 min-w-0">
        <Select aria-label="WhatsApp number" value={active?.id ?? ""} disabled={busy || sessions.length === 0}
          onChange={(e) => {
            const id = e.target.value;
            run(() => whatsappApi.activateSession(id), `Now using ${id}`);
          }}
          options={sessions.map((s) => ({ value: s.id, label: label(s) }))}
          placeholder={sessions.length === 0 ? "No WhatsApp number" : undefined} />
      </div>
      <IconButton size="sm" icon={Plus} label="Add a WhatsApp number" disabled={busy} onClick={() => setAdding(true)} />
      {active?.number && (
        <IconButton size="sm" icon={LogOut} label={`Log out ${active.id}`} disabled={busy}
          onClick={() => {
            if (confirm(`Log out ${active.id} (+${active.number})? It leaves the phone's Linked devices; scan again to relink.`)) {
              run(() => whatsappApi.logoutSession(active.id), `Logged out ${active.id}`).then((ok) => ok && onPair());
            }
          }} />
      )}
      {active && (
        <IconButton size="sm" icon={Trash2} label={`Remove ${active.id}`} disabled={busy}
          onClick={() => {
            if (confirm(`Log out and remove ${active.id}? Another number becomes active.`)) {
              run(() => whatsappApi.deleteSession(active.id), `Removed ${active.id}`);
            }
          }} />
      )}
    </div>
  );
}
