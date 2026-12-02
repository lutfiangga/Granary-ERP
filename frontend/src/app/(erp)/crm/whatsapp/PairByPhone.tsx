"use client";
import { useState } from "react";
import { whatsappApi } from "@/lib/api";
import { extractApiError } from "@/lib/apiError";
import { Button, Input, toast } from "@/components/ui";

/**
 * Link the active number with an 8-character code typed on the phone instead of scanning the QR.
 * `code` is the latest one from the status poll (WhatsApp renews it every 3 minutes).
 */
export default function PairByPhone({ code }: { code?: string | null }) {
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [requested, setRequested] = useState<string | null>(null);
  const shown = code || requested;

  const request = async () => {
    setBusy(true);
    try {
      setRequested((await whatsappApi.requestPairingCode(phone)).data.code);
    } catch (e) {
      toast.error(extractApiError(e));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="text-xs text-brand-ink hover:underline mt-3">
        Link with phone number instead
      </button>
    );
  }

  return (
    <div className="mt-4 pt-4 border-t border-line text-left">
      <p className="text-sm font-medium text-fg mb-2">Link with phone number</p>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); request(); }}>
        <Input inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)}
          placeholder="6281234567890" aria-label="WhatsApp number with country code" />
        <Button type="submit" size="sm" loading={busy} disabled={!phone.trim()}>Get code</Button>
      </form>
      <p className="text-xs text-fg-muted mt-1">With the country code, no leading 0 or +.</p>
      {shown && (
        <div className="mt-3 text-center">
          <p className="text-2xl font-semibold tracking-[0.2em] text-fg tabular" aria-live="polite">
            {shown.slice(0, 4)}-{shown.slice(4)}
          </p>
          <p className="text-xs text-fg-muted mt-2">
            On the phone: WhatsApp → Linked devices → Link a device → Link with phone number instead, then type this
            code. It renews every 3 minutes.
          </p>
        </div>
      )}
    </div>
  );
}
