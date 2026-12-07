import { useQuery } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { hermesProblem } from "@/lib/hermes-problem";
import { watchesQuery } from "@/lib/hermes-queries";
import type { AgentPost } from "./agents-labels";
import { StatusPill } from "./ds/viz";
import { Button } from "./ui/button";

/**
 * Kill switch in the Hermès header. Pausing asks for a reason in a confirmation dialog; resuming
 * goes through the shared post helper, which opens the passkey sheet when the API asks for it.
 */
export function HermesControls({ post, disabled }: { post: AgentPost; disabled: boolean }) {
  const watches = useQuery(watchesQuery);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState("");
  const controls = watches.data?.controls;
  if (!controls)
    return watches.isError ? <StatusPill tone="unk">État des agents inconnu</StatusPill> : null;
  const update = async (paused: boolean, reason?: string) => {
    setProblem("");
    try {
      await post("/agents/controls", {
        expectedRevision: controls.revision,
        paused,
        ...(reason ? { reason } : {}),
      });
      setConfirming(false);
    } catch (error) {
      setProblem(hermesProblem(error));
    }
  };
  return (
    <div className="hp-controls">
      <StatusPill tone={controls.paused ? "danger" : "ok"}>
        {controls.paused ? "Agents en pause" : "Agents actifs"}
      </StatusPill>
      {controls.paused ? (
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => void update(false)}>
          <Play /> Reprendre
        </Button>
      ) : (
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => setConfirming(true)}>
          <Pause /> Tout mettre en pause
        </Button>
      )}
      {controls.paused && controls.reason && (
        <span className="hp-controls-reason faint small" title={controls.reason}>
          {controls.reason}
        </span>
      )}
      {problem && !confirming && (
        <p className="agents-problem" role="alert">
          {problem}
        </p>
      )}
      {confirming && (
        <PauseDialog
          problem={problem}
          disabled={disabled}
          cancel={() => {
            setConfirming(false);
            setProblem("");
          }}
          confirm={(reason) => void update(true, reason)}
        />
      )}
    </div>
  );
}

function PauseDialog({
  problem,
  disabled,
  cancel,
  confirm,
}: {
  problem: string;
  disabled: boolean;
  cancel: () => void;
  confirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const title = useId();
  useEffect(() => {
    field.current?.focus();
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [cancel]);
  return (
    <div className="hp-overlay">
      <form
        className="hp-dialog card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        onSubmit={(event) => {
          event.preventDefault();
          confirm(reason.trim());
        }}
      >
        <h2 id={title}>Mettre tous les agents en pause ?</h2>
        <p className="dim">
          Aucune veille, tâche, conversation outillée, tâche de code ni plan ne sera plus admis, et
          l’arrêt des exécutions en cours sera demandé. La reprise exige une clé d’accès.
        </p>
        <label className="hp-field">
          Motif
          <textarea
            ref={field}
            value={reason}
            maxLength={400}
            rows={3}
            required
            onChange={(event) => setReason(event.target.value)}
            placeholder="Par exemple : comportement inattendu d’une veille"
          />
        </label>
        {problem && (
          <p className="agents-problem" role="alert">
            {problem}
          </p>
        )}
        <div className="hp-actions">
          <Button type="button" variant="ghost" onClick={cancel}>
            Annuler
          </Button>
          <Button type="submit" variant="destructive" disabled={disabled || !reason.trim()}>
            Mettre en pause
          </Button>
        </div>
      </form>
    </div>
  );
}
