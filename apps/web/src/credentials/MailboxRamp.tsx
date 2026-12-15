// SPDX-License-Identifier: AGPL-3.0-only
// A new Mailbox's ramp on its card: how many emails a day it plans while new, below its daily limit.
// An account that is older and already sending can start higher, once, at the floor and before its first email.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/Button";
import { markEstablished, rampKey, rampQuery } from "./actions";

export function MailboxRamp(p: { workspaceId: string; credentialId: string; name: string; mayEdit: boolean }) {
  const client = useQueryClient();
  const query = useQuery(rampQuery(p.workspaceId, p.credentialId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const establish = async () => {
    setSaving(true);
    try {
      const failed = await markEstablished(p.workspaceId, p.credentialId);
      setError(failed === "not_at_floor" ? "It has already moved off its starting pace or sent email, so it can't start higher now." : failed ? "That didn't save. Try again." : undefined);
      await client.invalidateQueries({ queryKey: rampKey(p.workspaceId, p.credentialId) });
    } catch {
      setError("That didn't save. Try again.");
    } finally {
      setSaving(false);
    }
  };
  // Nothing waits on this line, so a failed read shows nothing rather than an error. A refusal stays
  // in view even when the refreshed ramp no longer needs the line.
  const r = query.isSuccess && query.data.ramp !== null && query.data.ramp < query.data.dailyLimit ? query.data : undefined;
  if (!r && !error) return null;
  return (
    <p>
      {r && <>New account: it sends at most {r.ramp} emails a day for now, rising after days without bounces up to its daily limit of {r.dailyLimit}.</>}
      {r && p.mayEdit && r.mayEstablish && (
        <Button size="sm" variant="outline" className="ml-2" aria-label={`Start higher, already established: ${p.name}`} pending={saving} onClick={() => void establish()}>
          It's an established account
        </Button>
      )}{" "}
      {error && <span role="alert">{error}</span>}
    </p>
  );
}
