import type { ControlClient, ControlWorkerNode } from "@spcode/shared/control-client";
import type { SuperAgentPublicConfig } from "@spcode/shared/superagent";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

type WorkerTopology = "remote-single" | "remote-cluster" | "mixed-single" | "mixed-cluster";

export function WorkerManagement({
  client,
  config,
  nodes,
  onChanged,
}: {
  client: ControlClient;
  config: SuperAgentPublicConfig | null;
  nodes: ControlWorkerNode[];
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation("superagent");
  const [topology, setTopology] = useState<WorkerTopology>("remote-single");
  const [name, setName] = useState("worker-local-1");
  const [owner, setOwner] = useState("");
  const [capacity, setCapacity] = useState(1);
  const [repos, setRepos] = useState("");
  const [pairToken, setPairToken] = useState("");
  const [expiresAt, setExpiresAt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const command = useMemo(() => {
    if (!pairToken) return "";
    return [
      "pnpm install",
      "pnpm --filter @spcode/worker-node build",
      "",
      `SPCODE_CONTROL_PLANE_URL=${window.location.origin} \\`,
      `SPCODE_WORKER_PAIR_TOKEN=${pairToken} \\`,
      `SPCODE_WORKER_NODE_NAME=${name.trim() || "worker-local-1"} \\`,
      "SPCODE_WORKER_NODE_DATA_DIR=$HOME/.spcode/worker-node \\",
      "SPCODE_WORKER_REPO_PATH=$PWD \\",
      `SPCODE_WORKER_NODE_CAPACITY=${capacity} \\`,
      "pnpm --filter @spcode/worker-node start",
    ].join("\n");
  }, [capacity, name, pairToken]);

  useEffect(() => {
    if (!pairToken) return;
    const timer = setInterval(() => void onChanged(), 2000);
    return () => clearInterval(timer);
  }, [onChanged, pairToken]);

  const createPairing = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await client.createWorkerPairing({
        name: name.trim(),
        owner: owner.trim(),
        capacity,
        repos: repos
          .split(",")
          .map((repo) => repo.trim())
          .filter(Boolean),
      });
      setPairToken(result.pairToken);
      setExpiresAt(result.expiresAt);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const toggleBuiltIn = async () => {
    setBusy(true);
    setError("");
    try {
      if (!config?.localWorkerEnabled) {
        const preflight = await client.preflightBuiltInWorker();
        if (!preflight.ok) {
          const failed = preflight.checks
            .filter((check) => !check.ok)
            .map((check) => check.message)
            .join("；");
          throw new Error(t("workers.preflightFailed", { checks: failed }));
        }
      }
      await client.superAgentCommand({
        type: "config.update",
        patch: { localWorkerEnabled: !config?.localWorkerEnabled },
      });
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const restart = async (node: ControlWorkerNode) => {
    if (!window.confirm(t("workers.restartConfirm", { name: node.name }))) return;
    setBusy(true);
    setError("");
    try {
      await client.restartWorkerNode(node.id);
      setNotice(t("workers.restartRequested", { name: node.name }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (node: ControlWorkerNode) => {
    if (!window.confirm(t("workers.revokeConfirm", { name: node.name }))) return;
    setBusy(true);
    setError("");
    try {
      await client.revokeWorkerNode(node.id);
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const deleteWorker = async (node: ControlWorkerNode) => {
    if (!window.confirm(t("workers.deleteConfirm", { name: node.name }))) return;
    setBusy(true);
    setError("");
    try {
      await client.deleteWorkerNode(node.id);
      setNotice(t("workers.deleted", { name: node.name }));
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sa-card sa-card-padded" data-testid="worker-management">
      <div>
        <h2 className="sa-section-title">{t("workers.title")}</h2>
        <p className="sa-section-description">{t("workers.subtitle")}</p>
      </div>

      <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {(["remote-single", "remote-cluster", "mixed-single", "mixed-cluster"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            onClick={() => setTopology(mode)}
            className={`min-h-24 rounded-xl border px-4 py-4 text-left text-[12px] transition-colors ${topology === mode ? "border-accent bg-accent-soft text-text-primary shadow-sm" : "border-border bg-bg-main text-text-secondary hover:bg-bg-hover"}`}
            data-testid={`worker-mode-${mode}`}
          >
            <span className="block font-medium">{t(`workers.modes.${mode}.title`)}</span>
            <span className="mt-1 block text-[10px] leading-4 text-text-tertiary">
              {t(`workers.modes.${mode}.description`)}
            </span>
          </button>
        ))}
      </div>

      <div className="mt-5 rounded-xl border border-border bg-bg-main p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-[12px] font-medium text-text-primary">{t("workers.builtInTitle")}</h3>
            <p className="mt-1 text-[11px] text-text-tertiary">{t("workers.builtInHint")}</p>
          </div>
          <button
            type="button"
            disabled={busy || !config}
            onClick={() => void toggleBuiltIn()}
            className="rounded-lg border border-border px-3 py-2 text-[11px] text-text-secondary disabled:opacity-40"
            data-testid="toggle-built-in-worker"
          >
            {config?.localWorkerEnabled ? t("workers.disableBuiltIn") : t("workers.enableBuiltIn")}
          </button>
        </div>
      </div>

      {
        <div className="mt-5 rounded-xl border border-border p-5">
          <h3 className="text-[12px] font-medium text-text-primary">{t("workers.addNode")}</h3>
          <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-[minmax(140px,1fr)_minmax(140px,1fr)_90px_minmax(220px,1.2fr)_auto]">
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-label={t("workers.nodeName")}
              className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
              data-testid="worker-node-name"
            />
            <input
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
              placeholder={t("workers.ownerPlaceholder")}
              aria-label={t("workers.owner")}
              className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
              data-testid="worker-node-owner"
            />
            <input
              type="number"
              min={1}
              max={4}
              value={capacity}
              onChange={(event) => setCapacity(Number(event.target.value))}
              aria-label={t("workers.nodeCapacity")}
              className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
              data-testid="worker-node-capacity"
            />
            <input
              value={repos}
              onChange={(event) => setRepos(event.target.value)}
              placeholder={t("workers.reposPlaceholder")}
              aria-label={t("workers.allowedRepos")}
              className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
            />
            <button
              type="button"
              disabled={busy || !name.trim() || !Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4}
              onClick={() => void createPairing()}
              className="rounded-lg bg-accent px-4 py-2 text-[12px] text-on-accent disabled:opacity-40"
              data-testid="create-worker-pairing"
            >
              {t("workers.createPairing")}
            </button>
          </div>
          {pairToken && (
            <div className="mt-4" data-testid="worker-pairing-guide">
              <div className="text-[11px] text-warning">
                {t("workers.pairingExpiry", { time: new Date(expiresAt).toLocaleString() })}
              </div>
              <pre
                className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-main p-3 text-[10px] leading-5 text-text-secondary"
                data-testid="worker-pairing-command"
              >
                {command}
              </pre>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => void navigator.clipboard.writeText(command)}
                  className="rounded-lg border border-border px-3 py-2 text-[11px] text-text-secondary"
                >
                  {t("workers.copyCommand")}
                </button>
                <button
                  type="button"
                  onClick={() => void onChanged()}
                  className="rounded-lg border border-border px-3 py-2 text-[11px] text-text-secondary"
                >
                  {t("workers.checkConnection")}
                </button>
              </div>
              <p className="mt-3 text-[11px] leading-5 text-text-tertiary">
                {topology === "remote-cluster" ? t("workers.clusterGuide") : t("workers.singleGuide")}
              </p>
            </div>
          )}
        </div>
      }

      {(topology === "mixed-single" || topology === "mixed-cluster") && (
        <p className="mt-4 rounded-lg border border-warning/40 bg-warning/5 p-3 text-[11px] leading-5 text-warning">
          {t("workers.mixedGuide")}
        </p>
      )}

      {error && (
        <div className="mt-4 rounded-lg border border-danger/30 bg-danger/5 p-3 text-[11px] text-danger" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div
          className="mt-4 rounded-lg border border-success/30 bg-success/5 p-3 text-[11px] text-success"
          role="status"
        >
          {notice}
        </div>
      )}

      <div className="mt-5 space-y-3">
        {nodes.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-[11px] text-text-tertiary">
            {t("workers.noNodes")}
          </p>
        ) : (
          nodes.map((node) => (
            <WorkerNodeCard
              key={node.id}
              client={client}
              node={node}
              busy={busy}
              onChanged={onChanged}
              onRestart={() => void restart(node)}
              onRevoke={() => void revoke(node)}
              onDelete={() => void deleteWorker(node)}
            />
          ))
        )}
      </div>
    </section>
  );
}

function WorkerNodeCard({
  client,
  node,
  busy,
  onChanged,
  onRestart,
  onRevoke,
  onDelete,
}: {
  client: ControlClient;
  node: ControlWorkerNode;
  busy: boolean;
  onChanged: () => Promise<void>;
  onRestart: () => void;
  onRevoke: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation("superagent");
  const [capacity, setCapacity] = useState(node.configuration.capacity);
  const [name, setName] = useState(node.name);
  const [owner, setOwner] = useState(node.owner);
  const [allowedRepos, setAllowedRepos] = useState(node.configuration.repos.join(", "));
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const applied = node.configuration.appliedVersion === node.configuration.version;
  const revoked = node.status === "REVOKED";
  const parsedRepos = allowedRepos
    .split(",")
    .map((repo) => repo.trim())
    .filter(Boolean);
  const reposDirty = parsedRepos.join(",") !== node.configuration.repos.join(",");

  useEffect(() => {
    if (editing) return;
    setName(node.name);
    setOwner(node.owner);
    setCapacity(node.configuration.capacity);
    setAllowedRepos(node.configuration.repos.join(", "));
  }, [editing, node.name, node.owner, node.configuration.capacity, node.configuration.repos]);

  const saveMetadata = async () => {
    setSaving(true);
    setError("");
    try {
      await client.updateWorkerNode(node.id, { name: name.trim(), owner: owner.trim() });
      setEditing(false);
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="rounded-xl border border-border bg-bg-main p-4"
      data-testid={`worker-node-${node.name}`}
      data-worker-id={node.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`h-2 w-2 rounded-full ${node.status === "ACTIVE" ? "bg-success" : revoked ? "bg-danger" : "bg-warning"}`}
        />
        <span className="font-medium text-text-primary">{node.name}</span>
        <span className="sa-badge sa-badge-muted">{node.status}</span>
        <span className={`ml-auto text-[10px] ${applied ? "text-success" : "text-warning"}`}>
          {applied ? t("workers.configApplied") : t("workers.configPending")}
        </span>
        <button
          type="button"
          disabled={busy || saving}
          onClick={() => setEditing((current) => !current)}
          className="rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary"
          data-testid={`edit-worker-${node.name}`}
        >
          {editing ? t("workers.cancelEdit") : t("workers.edit")}
        </button>
        {revoked && (
          <button
            type="button"
            disabled={busy || saving}
            onClick={onDelete}
            className="rounded-md border border-danger/30 px-2 py-1 text-[11px] text-danger"
            data-testid={`delete-worker-${node.name}`}
          >
            {t("workers.delete")}
          </button>
        )}
      </div>
      {node.owner.trim() && (
        <div className="mt-2 text-[11px] text-text-secondary" data-testid={`worker-owner-${node.id}`}>
          {t("workers.ownerDisplay", { owner: node.owner })}
        </div>
      )}
      <div className="mt-1 break-all font-mono text-[10px] text-text-tertiary">{node.id}</div>
      <div className="mt-2 text-[10px] text-text-tertiary">
        {t("operations.heartbeat", {
          time: node.last_heartbeat_at ? new Date(node.last_heartbeat_at).toLocaleString() : "-",
        })}
      </div>

      {editing && (
        <div className="mt-4 rounded-lg border border-border bg-bg-elevated p-4" data-testid="worker-metadata-editor">
          <div className="sa-form-grid">
            <label className="sa-field">
              <span className="sa-field-label">{t("workers.nodeName")}</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                aria-label={t("workers.nameFor", { name: node.name })}
                className="form-control sa-input"
                data-testid="worker-edit-name"
              />
            </label>
            <label className="sa-field">
              <span className="sa-field-label">{t("workers.owner")}</span>
              <input
                value={owner}
                onChange={(event) => setOwner(event.target.value)}
                aria-label={t("workers.ownerFor", { name: node.name })}
                className="form-control sa-input"
                data-testid="worker-edit-owner"
              />
            </label>
          </div>
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              disabled={saving || !name.trim()}
              onClick={() => void saveMetadata()}
              className="rounded-md bg-accent px-3 py-1.5 text-[11px] text-on-accent disabled:opacity-40"
              data-testid="save-worker-metadata"
            >
              {t("workers.saveMetadata")}
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="sa-error mt-3" role="alert">
          {error}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          value={allowedRepos}
          disabled={revoked}
          onChange={(event) => setAllowedRepos(event.target.value)}
          placeholder={t("workers.reposPlaceholder")}
          aria-label={t("workers.reposFor", { name: node.name })}
          className="form-control min-w-52 flex-1 rounded-md border border-border bg-bg-main px-2 py-1 text-[11px]"
          data-testid={`worker-repos-${node.name}`}
        />
        <button
          type="button"
          disabled={busy || revoked || !reposDirty}
          onClick={async () => {
            await client.updateWorkerNode(node.id, { repos: parsedRepos });
            await onChanged();
          }}
          className="rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary disabled:opacity-40"
          data-testid={`save-worker-repos-${node.name}`}
        >
          {t("workers.saveRepos")}
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          type="number"
          min={1}
          max={4}
          value={capacity}
          disabled={revoked}
          onChange={(event) => setCapacity(Number(event.target.value))}
          aria-label={t("workers.capacityFor", { name: node.name })}
          className="form-control w-20 rounded-md border border-border bg-bg-main px-2 py-1 text-[11px]"
        />
        <button
          type="button"
          disabled={busy || revoked || capacity === node.configuration.capacity || capacity < 1 || capacity > 4}
          onClick={async () => {
            await client.updateWorkerNode(node.id, { capacity });
            await onChanged();
          }}
          className="rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary disabled:opacity-40"
          data-testid={`save-worker-capacity-${node.name}`}
        >
          {t("workers.saveCapacity")}
        </button>
        <button
          type="button"
          disabled={busy || revoked}
          onClick={async () => {
            await client.updateWorkerNode(node.id, { drain: !node.configuration.drain });
            await onChanged();
          }}
          className="rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary disabled:opacity-40"
          data-testid={`drain-worker-${node.name}`}
        >
          {node.configuration.drain ? t("workers.resume") : t("workers.drain")}
        </button>
        <button
          type="button"
          disabled={busy || node.status !== "ACTIVE"}
          onClick={onRestart}
          className="rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary disabled:opacity-40"
          data-testid={`restart-worker-${node.name}`}
        >
          {t("workers.restart")}
        </button>
        {!revoked && (
          <button
            type="button"
            disabled={busy}
            onClick={onRevoke}
            className="rounded-md border border-danger/30 px-2 py-1 text-[11px] text-danger disabled:opacity-40"
          >
            {t("workers.revoke")}
          </button>
        )}
      </div>
    </div>
  );
}
