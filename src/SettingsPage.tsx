import { ServiceLogsPanel } from "./ServiceLogsPanel";
import { openAgentInitialization, confirmAgentAction, type InitializationJob } from "./agent-initialize.js";
import { BackupPolicyPanel } from "./service-agents";
import { openVoltUpdates } from "./update-flow";
import { useCallback, useEffect, useState } from "react";

import { api, request, type InterfaceSettings, type KernelStatus, type NeptuneAvailability, type TrashSettings } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { Icon } from "./icons";
import { DragDots, Modal } from "./Ui";
import { applyAccent, downloadBlob, errorMessage, formatDate, moveItem, type Toast } from "./ui-helpers";

type SectionId = "appearance" | "security" | "backup" | "updates" | "logs" | "cryptography";
type DropTarget = { id: string; before: boolean } | null;

function StatusRow({ label, text, ok }: { label: string; text: string; ok?: boolean }) {
  return <div className="status-row"><span>{label}</span><strong className={ok === false ? "danger-text" : ok ? "ok-text" : ""}>{text}{ok === undefined ? null : <span className={`status-square${ok ? "" : " offline"}`} />}</strong></div>;
}


function SettingCard({ id, index, title, description, children, dragging, dropTarget, onMove, onDragStart, onDragEnd, onDragPosition, onDrop }: {
  id: SectionId;
  index: number;
  title: string;
  description?: string;
  children: React.ReactNode;
  dragging: string | null;
  dropTarget: DropTarget;
  onMove: (direction: -1 | 1) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragPosition: (before: boolean) => void;
  onDrop: () => void;
}) {
  const [dragReady, setDragReady] = useState(false);
  const dropClass = dropTarget?.id === id ? (dropTarget.before ? " drop-before" : " drop-after") : "";
  return <section className={`setting-card setting-${id} universal-card${dragging === id ? " dragging" : ""}${dropClass}`} draggable={dragReady} onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; onDragStart(); }} onDragEnd={() => { setDragReady(false); onDragEnd(); }} onDragOver={(event) => { event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); onDragPosition(event.clientY < rect.top + rect.height / 2); }} onDrop={(event) => { event.preventDefault(); setDragReady(false); onDrop(); }}>
    <header className="setting-card-head"><span className="card-ordinal">{String(index + 1).padStart(2, "0")}</span><h2>{title}</h2><DragDots label={`Move ${title} section`} onPointerDown={() => setDragReady(true)} onPointerUp={() => setDragReady(false)} onKeyDown={(event) => { if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return; event.preventDefault(); onMove(event.key === "ArrowUp" ? -1 : 1); }} /></header>
    {description && <p className="visually-hidden">{description}</p>}
    <div className="setting-content">{children}</div>
  </section>;
}

function SettingGroup({ title, description, className = "", children }: { title: string; description?: string; className?: string; children: React.ReactNode }) {
  return <div className={`setting-group${className ? ` ${className}` : ""}`}><h3>{title}</h3>{description && <p>{description}</p>}<div className="setting-group-content">{children}</div></div>;
}

export function SettingsPage({ settings, onSettings, onLocked, toast }: { settings: InterfaceSettings; onSettings: (settings: InterfaceSettings) => void; onLocked: () => void; toast: Toast }) {
  const [accent, setAccent] = useState(settings.accent);
  const [accessOpen, setAccessOpen] = useState(false);
  const [currentKey, setCurrentKey] = useState("");
  const [newKey, setNewKey] = useState("");
  const [confirmKey, setConfirmKey] = useState("");
  const [kernelOpen, setKernelOpen] = useState(false);
  const [kernel, setKernel] = useState<KernelStatus | null>(null);
  const [kernelService, setKernelService] = useState<KernelStatus | null>(null);
  const [kernelUrl, setKernelUrl] = useState("");
  const [kernelToken, setKernelToken] = useState("");
  const [kernelTokenConfirm, setKernelTokenConfirm] = useState("");
  const [kernelServiceOpen, setKernelServiceOpen] = useState(false);
  const [kernelServiceToken, setKernelServiceToken] = useState("");
  const [kernelServiceConfirm, setKernelServiceConfirm] = useState("");
  const [trashSettings, setTrashSettings] = useState<TrashSettings | null>(null);
  const [trashRetentionInput, setTrashRetentionInput] = useState("30");
  const [trashConfirmOpen, setTrashConfirmOpen] = useState(false);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [inspection, setInspection] = useState<Awaited<ReturnType<typeof api.inspectBackup>> | null>(null);
  const [restorePhrase, setRestorePhrase] = useState("");
  const [restoreKey, setRestoreKey] = useState("");
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [vaultRestoreFile, setVaultRestoreFile] = useState<File | null>(null);
  const [vaultInspection, setVaultInspection] = useState<Awaited<ReturnType<typeof api.inspectVaultFile>> | null>(null);
  const [vaultRestorePhrase, setVaultRestorePhrase] = useState("");
  const [vaultRestoreKey, setVaultRestoreKey] = useState("");
  const [vaultRestoreOpen, setVaultRestoreOpen] = useState(false);
  const [version, setVersion] = useState<Awaited<ReturnType<typeof api.updateStatus>> | null>(null);
  const [neptune, setNeptune] = useState<NeptuneAvailability | null>(null);
  const [busy, setBusy] = useState("");
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget>(null);

  const loadKernel = useCallback(() => api.kernelAccess().then((value) => { setKernel(value); setKernelUrl(value.url); }).catch((error) => toast(errorMessage(error), "error")), [toast]);
  const loadKernelService = useCallback(() => api.kernelServiceAccess().then(setKernelService).catch((error) => toast(errorMessage(error), "error")), [toast]);
  useEffect(() => {
    void loadKernel();
    void loadKernelService();
    api.updateStatus().then(setVersion).catch(() => setVersion(null));
    api.neptuneAvailability().then(setNeptune).catch(() => setNeptune(null));
    api.trashSettings()
      .then((value) => { setTrashSettings(value); setTrashRetentionInput(String(value.retention_days)); })
      .catch((error) => toast(errorMessage(error), "error"));
  }, [loadKernel, loadKernelService, toast]);
  useEffect(() => setAccent(settings.accent), [settings.accent]);
  useEffect(() => () => applyAccent(settings.accent), [settings.accent]);

  useEffect(() => {
    const poll = () => api.neptuneAvailability().then(setNeptune).catch(() => setNeptune(previous => ({ installed: null, linked: null, ...previous, state: "unavailable" })));
    const timer = setInterval(() => void poll(), 15000); return () => clearInterval(timer);
  }, []);

  function closeAccess() { setAccessOpen(false); setCurrentKey(""); setNewKey(""); setConfirmKey(""); }
  function closeKernel() { setKernelOpen(false); setKernelToken(""); setKernelTokenConfirm(""); }
  function closeKernelService() { setKernelServiceOpen(false); setKernelServiceToken(""); setKernelServiceConfirm(""); }
  function closeRestore() { setRestoreOpen(false); setInspection(null); setRestoreFile(null); setRestorePhrase(""); setRestoreKey(""); }
  function closeVaultRestore() { setVaultRestoreOpen(false); setVaultInspection(null); setVaultRestoreFile(null); setVaultRestorePhrase(""); setVaultRestoreKey(""); }
  const initializeNeptune = () => openAgentInitialization({
    component: "Servitor Backup", service: "volt",
    description: "Connect this service to the local Servitor backup worker. An existing agent is reused.",
    profile: "Required pipelines: recovery ZIP and personal.volt mirror. Each keeps its own schedule.",
    codeLabel: "Dual-pipeline setup code",
    initialize: input => api.initializeNeptune(input.enrollment_code || "", input.request_id),
    observe: id => api.neptuneInitialization(id || ""),
    recover: async hint => {
      if (hint?.id) return api.neptuneInitialization(hint.id);
      const result = await request<{ jobs: (InitializationJob & { service?: string })[] }>("/api/v1/update-flow/jobs");
      return result.jobs.find(job => job.service === "neptune-initialization" &&
        (hint?.request_id ? job.request_id === hint.request_id : !["COMPLETED", "FAILED"].includes(job.state)));
    },
    verify: async () => {
      const availability = await api.neptuneAvailability(); setNeptune(availability);
      return { ready: availability.state === "linked" && availability.linked === true &&
        availability.project?.mirror?.root === "volt" && availability.project.mirror.mode === "single-file",
        message: "Both the recovery ZIP and single-file mirror must be enrolled and reachable." };
    },
  });

  const unlinkNeptune = async () => {
    if (!(["linked", "unlinking"].includes(neptune?.state ?? "")) || !await confirmAgentAction({
      title: "Disconnect backup worker", confirmLabel: "Unlink agent",
      message: "Automatic ZIP and personal.volt backups will stop. Saved data remains in Saturn. Other services and the shared backup worker stay connected. Volt will need a new setup code to link again.",
    })) return;
    setBusy("neptune-unlink");
    try {
      const accepted = await api.unlinkNeptune();
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const job = await api.updateJob(accepted.id);
        if (job.state === "COMPLETED") { setNeptune(await api.neptuneAvailability()); toast("Volt disconnected from the backup worker. Automatic backups are off."); return; }
        if (job.state === "FAILED") throw new Error(job.message || "Backup disconnection failed");
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      throw new Error("The backup worker is still finishing an accepted backup. Check its status before retrying.");
    } catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  };

  async function saveInterface(update: Partial<InterfaceSettings>, success = "Setting saved") {
    const optimistic = { ...settings, ...update };
    onSettings(optimistic);
    try { onSettings(await api.updateInterface(update)); toast(success); }
    catch (error) { onSettings(settings); applyAccent(settings.accent); toast(errorMessage(error), "error"); }
  }

  async function saveAccent(value: string) {
    applyAccent(value);
    await saveInterface({ accent: value });
  }

  async function changeKey(event: React.FormEvent) {
    event.preventDefault();
    if (!newKey.length) return toast("Enter a new Access Key", "error");
    if (newKey !== confirmKey) return toast("The new Access Keys do not match", "error");
    setBusy("access");
    try {
      const result = await api.changeAccessKey(currentKey, newKey);
      if (result.startup_key_updated === false) {
        toast("Access Key changed. The startup key file could not be synchronized, so Volt will request the key after a server restart.", "error");
      } else {
        toast("Access Key changed. Active sessions have been closed.");
      }
      onLocked();
    }
    catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function saveKernel(event: React.FormEvent) {
    event.preventDefault();
    if (kernelToken.length < 32) return toast("The Kernel token must contain at least 32 characters", "error");
    if (kernelToken !== kernelTokenConfirm) return toast("The Kernel tokens do not match", "error");
    setBusy("kernel");
    try { setKernel(await api.setKernelAccess({ token: kernelToken })); closeKernel(); toast("New Kernel access token saved"); }
    catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function saveKernelService(event: React.FormEvent) {
    event.preventDefault();
    if (kernelServiceToken !== kernelServiceConfirm) return toast("Kernel service token entries do not match", "error");
    setBusy("kernel-service");
    try {
      const saved = await api.setKernelServiceAccess(kernelServiceToken, kernelUrl);
      setKernelService(saved);
      setKernelUrl(saved.url);
      void loadKernel();
      closeKernelService();
      toast("Kernel Register token validated and saved");
    } catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function commitKernelUrl() {
    if (!kernel || kernelUrl === kernel.url) return;
    if (!kernelService?.configured) return toast("Set KERNEL_SERVICE_TOKEN to validate the new Kernel URL", "error");
    setBusy("kernel-url");
    try { const saved = await api.setKernelAccess({ url: kernelUrl }); setKernel(saved); setKernelUrl(saved.url); void loadKernelService(); toast("Kernel URL verified and saved"); }
    catch (error) { setKernelUrl(kernel.url); toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function commitTrashRetention(retentionDays: number) {
    setBusy("trash-retention");
    try {
      const saved = await api.updateTrashSettings(retentionDays);
      setTrashSettings(saved);
      setTrashRetentionInput(String(saved.retention_days));
      setTrashConfirmOpen(false);
      toast(saved.purged_entries
        ? `Trash retention saved. ${saved.purged_entries} expired ${saved.purged_entries === 1 ? "entity was" : "entities were"} permanently deleted.`
        : "Trash retention saved");
    } catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  function saveTrashRetention(event: React.FormEvent) {
    event.preventDefault();
    const retentionDays = Number(trashRetentionInput);
    const minimum = trashSettings?.min_days ?? 1;
    const maximum = trashSettings?.max_days ?? 365;
    if (!Number.isInteger(retentionDays) || retentionDays < minimum || retentionDays > maximum) {
      toast(`Trash retention must be a whole number from ${minimum} to ${maximum} days`, "error");
      return;
    }
    if (retentionDays === trashSettings?.retention_days) return;
    if (trashSettings && retentionDays < trashSettings.retention_days) {
      setTrashConfirmOpen(true);
      return;
    }
    void commitTrashRetention(retentionDays);
  }

  async function getFile(kind: "vault" | "backup" | "logs") {
    setBusy(kind);
    try {
      const result = kind === "vault" ? await api.downloadVaultFile() : kind === "backup" ? await api.downloadBackup() : await api.downloadLogs();
      downloadBlob(result.blob, result.disposition, kind === "vault" ? "personal.volt" : kind === "logs" ? "volt-logs.zip" : "volt-backup.zip");
      toast(kind === "vault" ? "personal.volt downloaded" : kind === "logs" ? "Log archive created" : "ZIP backup created");
    } catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function inspect(file: File | null) {
    if (!file) return;
    setBusy("restore");
    try { setRestoreFile(file); setInspection(await api.inspectBackup(file)); setRestorePhrase(""); }
    catch (error) { setRestoreFile(null); setInspection(null); toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function restore() {
    if (!restoreFile || !inspection || restorePhrase !== "RESTORE") return;
    setBusy("restore");
    try { await api.restoreBackup(restoreFile, inspection.digest, restoreKey); setRestoreKey(""); toast("State restored"); onLocked(); }
    catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function inspectVault(file: File | null) {
    if (!file) return;
    setBusy("vault-restore");
    try {
      setVaultRestoreFile(file);
      setVaultInspection(await api.inspectVaultFile(file));
      setVaultRestorePhrase("");
      setVaultRestoreKey("");
    } catch (error) {
      setVaultRestoreFile(null);
      setVaultInspection(null);
      toast(errorMessage(error), "error");
    } finally { setBusy(""); }
  }

  async function restoreVault() {
    if (!vaultRestoreFile || !vaultInspection || !vaultRestoreKey || vaultRestorePhrase !== "RESTORE") return;
    setBusy("vault-restore");
    try {
      await api.restoreVaultFile(vaultRestoreFile, vaultInspection.digest, vaultRestoreKey);
      setVaultRestoreKey("");
      toast("personal.volt restored");
      onLocked();
    } catch (error) { toast(errorMessage(error), "error"); }
    finally { setBusy(""); }
  }

  async function reorder(index: number, direction: -1 | 1) {
    const order = moveItem(settings.settings_order, index, direction);
    if (order !== settings.settings_order) await saveInterface({ settings_order: order }, `Settings order saved: position ${index + direction + 1}`);
  }

  async function dropSection(target: string, before: boolean) {
    if (!dragging) return;
    const next = [...settings.settings_order];
    const from = next.indexOf(dragging);
    const rawTarget = next.indexOf(target);
    if (from < 0 || rawTarget < 0) return;
    const [item] = next.splice(from, 1);
    let destination = rawTarget + (before ? 0 : 1);
    if (from < destination) destination -= 1;
    next.splice(destination, 0, item);
    setDragging(null); setDropTarget(null);
    await saveInterface({ settings_order: next }, `Settings order saved: position ${next.indexOf(dragging) + 1}`);
  }


  const sections: Record<SectionId, { title: string; eyebrow: string; description?: string; content: React.ReactNode }> = {
    appearance: { title: "Appearance", eyebrow: "APPEARANCE", description: "Accent color, sidebar position, and vault ordering.", content: <>
      <SettingGroup className="appearance-color" title="Color correction" description="Changes appear immediately on the unlock screen and in the open vault; use Apply to save them."><div className="accent-controls"><label className="accent-swatch"><span className="accent-swatch-color" style={{ background: accent }} /><span className="visually-hidden">Choose color</span><input type="color" value={accent} onChange={(event) => { setAccent(event.target.value.toUpperCase()); applyAccent(event.target.value); }} /></label><label className="visually-hidden" htmlFor="accent-hex">HEX</label><input id="accent-hex" className="accent-hex" value={accent} pattern="#[0-9A-Fa-f]{6}" maxLength={7} onChange={(event) => { setAccent(event.target.value.toUpperCase()); if (/^#[0-9A-F]{6}$/i.test(event.target.value)) applyAccent(event.target.value); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void saveAccent(accent); } }} /><button className="button secondary" onClick={() => { setAccent("#00A8FF"); applyAccent("#00A8FF"); }}>Reset</button><button className="button" onClick={() => saveAccent(accent)}>Apply</button></div></SettingGroup>
      <SettingGroup className="appearance-sidebar" title="Left menu position" description="Reveal the sidebar at the screen edge or keep it permanently open."><label className="sidebar-mode-control"><input type="checkbox" checked={settings.sidebar_mode === "auto"} onChange={(event) => saveInterface({ sidebar_mode: event.target.checked ? "auto" : "fixed" })} /><span>Automatically show and hide the panel on hover</span></label></SettingGroup>
      <SettingGroup className="appearance-ranking" title="Vault ordering" description="Frequently used entries rise above less active entries. Manual dragging establishes a new baseline."><label className="sidebar-mode-control"><input type="checkbox" checked={settings.activity_ranking_enabled} onChange={(event) => saveInterface({ activity_ranking_enabled: event.target.checked }, event.target.checked ? "Activity ranking enabled" : "Manual vault order enabled")} /><span>Prioritize entries by interaction activity</span></label></SettingGroup>
    </> },
    security: { title: "Security", eyebrow: "SECURITY", description: "Access Key, trash retention, and two distinct Kernel service credentials.", content: <>
      <SettingGroup className="access-key-group" title="Changing Access Key" description="Changing the Access Key closes every other active browser session."><button className="button secondary reference-action" onClick={() => { setCurrentKey(""); setNewKey(""); setConfirmKey(""); setAccessOpen(true); }}>Change Access Key</button></SettingGroup>
      <SettingGroup className="trash-retention-group" title="Trash retention" description="Applies to entities already in trash. Shortening the period may permanently delete older entities immediately."><form className="trash-retention-control" onSubmit={saveTrashRetention}><label className="control-label compact">Retention, days<input type="number" inputMode="numeric" required min={trashSettings?.min_days ?? 1} max={trashSettings?.max_days ?? 365} step={1} value={trashRetentionInput} disabled={!trashSettings || busy === "trash-retention"} onChange={(event) => setTrashRetentionInput(event.target.value)} /></label><button className="button secondary" disabled={!trashSettings || busy === "trash-retention" || trashRetentionInput === String(trashSettings.retention_days)}>{busy === "trash-retention" ? "Saving…" : "Save"}</button></form></SettingGroup>
      <SettingGroup className="kernel-group" title="Connection with Kernel"><div className="kernel-connection-row"><label className="visually-hidden" htmlFor="kernel-url">Kernel URL</label><input id="kernel-url" className="kernel-url" type="url" value={kernelUrl} disabled={busy === "kernel-url"} onChange={(event) => setKernelUrl(event.target.value)} onBlur={() => void commitKernelUrl()} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void commitKernelUrl(); } }} /><div className="kernel-reachability"><span>Kernel Register</span><strong className={kernelService == null ? "" : kernelService.reachable ? "ok-text" : "danger-text"}>{kernelService == null ? "Checking Service" : kernelService.reachable ? "Service Reachability" : kernelService.error ?? "Service Unavailable"}<span className={`status-square${kernelService == null ? " checking" : kernelService.reachable ? "" : " offline"}`} /></strong></div></div><button className="button secondary wide-kernel-action" onClick={() => { setKernelServiceToken(""); setKernelServiceConfirm(""); setKernelServiceOpen(true); }}>Change KERNEL_SERVICE_TOKEN · Volt → Kernel</button></SettingGroup>
      <SettingGroup className="volt-kernel-group" title="Volt - Kernel secure channel"><div className="kernel-connection-row"><div className="kernel-url channel-endpoint">Volt internal resolver</div><div className="kernel-reachability"><span>Kernel → Volt</span><strong className={kernel?.configured ? "ok-text" : "danger-text"}>{kernel?.configured ? "Token configured" : "Token not configured"}<span className={`status-square${kernel?.configured ? "" : " offline"}`} /></strong></div></div><button className="button secondary wide-kernel-action" onClick={() => { setKernelToken(""); setKernelTokenConfirm(""); setKernelOpen(true); }}>Change VOLT_KERNEL_TOKEN · Kernel → Volt</button></SettingGroup>
    </> },
    backup: { title: "Backup", eyebrow: "BACKUP", description: "Portable container, ZIP snapshot, and scheduled delivery to Saturn.", content: <div className="backup-content">
      <SettingGroup title="Manual snapshot" description="The logical snapshot contains entries, revisions, and settings, but not server device keys."><div className="button-row"><button className="button secondary reference-action" disabled={!!busy} onClick={() => getFile("backup")}><Icon name="download" />Create and download snapshot</button><button className="button secondary portable-vault-action" disabled={!!busy} onClick={() => getFile("vault")}><Icon name="download" />Download personal.volt</button></div></SettingGroup>
      <SettingGroup className="backup-neptune-group" title="Automatic backup to Saturn" description="The backup worker exports the standard ZIP and delivers the dedicated vault mirror independently.">
        <StatusRow label="Servitor backup worker:" text={!neptune ? "Checking" : neptune.state === "linked" ? "Linked" : neptune.state === "unlinking" ? "Unlinking" : neptune.state === "unlinked" ? "Not linked" : neptune.state === "authorization_failed" ? "Authorization failed" : neptune.linked ? "Unavailable · last known linked" : "Unavailable · installation unknown"} ok={neptune?.state === "linked"} />
        <BackupPolicyPanel service="volt" base="/api/v1/neptune/policy" />
        {neptune?.state === "linked" || neptune?.linked === true ? <button className="button secondary reference-action backup-unlink-action" type="button" disabled={!!busy || !["linked", "unlinking"].includes(neptune?.state ?? "")} onClick={() => void unlinkNeptune()}>{busy === "neptune-unlink" ? "Disconnecting backup worker…" : neptune?.state === "unlinking" ? "Retry backup disconnection" : "Disconnect backup worker"}</button>
          : <button className="button secondary reference-action backup-link-action" type="button" disabled={!neptune || neptune.state === "unavailable" && neptune.linked !== false} onClick={initializeNeptune}>{neptune?.state === "authorization_failed" ? "Repair backup connection" : "Connect backup worker"}</button>}
        </SettingGroup>
      <SettingGroup className="backup-restore-group" title="Restore local backup" description="Choose a logical ZIP snapshot or a portable personal.volt. The selected file is verified before replacement."><div className="restore-action-grid"><button className="button secondary" disabled={!!busy} onClick={() => setRestoreOpen(true)}>Restore ZIP snapshot</button><button className="button secondary" disabled={!!busy} onClick={() => setVaultRestoreOpen(true)}>Restore personal.volt</button></div></SettingGroup>
    </div> },
    updates: { title: "Updates", eyebrow: "UPDATES", description: "Local Servitor and trusted release registry.", content: <div className="updates-content"><SettingGroup className="update-pipeline-group" title="Update pipeline" description="Release discovery comes from Kernel Register; replacement and rollback are performed by the local Servitor."><p className="installed-version">Current installed version: <strong>v{version?.installed_version ?? "…"}</strong></p><StatusRow label="Local Servitor:" text={version?.updater.reachable ? "Service Reachability" : version?.updater.error ?? "Service Unavailable"} ok={version?.updater.reachable} /><StatusRow label="Kernel Register:" text={kernel?.reachable ? "Service Reachability" : kernel?.error ?? "Service Unavailable"} ok={kernel?.reachable} /><button className="button secondary reference-action update-action" disabled={!!busy} onClick={() => openVoltUpdates()}>Check for updates</button></SettingGroup></div> },
    logs: { title: "Logs", eyebrow: "LOGS", description: "Operational events without secret contents.", content: <ServiceLogsPanel base="/api/v1/audit" download="/api/v1/logs/archive" /> },
    cryptography: { title: "Cryptography", eyebrow: "CRYPTOGRAPHY", description: "Protection model for the local container.", content: <div className="crypto-grid"><div><strong>AES-256-GCM</strong><span>Individual data key for every entry</span></div><div><strong>Argon2id</strong><span>The Access Key unlocks the portable master key</span></div><div><strong>Dual wrapping</strong><span>Offline Access Key and server device key</span></div></div> },
  };

  return <>
    <div className="page settings-page"><div className="settings-list">{settings.settings_order.map((rawId, index) => {
      const id = rawId as SectionId;
      const section = sections[id];
      return <SettingCard key={id} id={id} index={index} title={section.title} description={section.description} dragging={dragging} dropTarget={dropTarget} onMove={(direction) => reorder(index, direction)} onDragStart={() => setDragging(id)} onDragEnd={() => { setDragging(null); setDropTarget(null); }} onDragPosition={(before) => setDropTarget({ id, before })} onDrop={() => dropSection(id, dropTarget?.id === id ? dropTarget.before : true)}>{section.content}</SettingCard>;
    })}</div></div>

    {accessOpen && <Modal title="Security" className="security-access-modal" dirty={Boolean(currentKey || newKey || confirmKey)} onClose={closeAccess}><form id="access-form" className="modal-body form-grid" onSubmit={changeKey}><label className="control-label">Current Access Key<input data-autofocus type="password" required autoComplete="current-password" value={currentKey} onChange={(event) => setCurrentKey(event.target.value)} /></label><label className="control-label">New Access Key<input type="password" required autoComplete="new-password" value={newKey} onChange={(event) => setNewKey(event.target.value)} /></label><label className="control-label">Repeat New Access Key<input type="password" required autoComplete="new-password" value={confirmKey} onChange={(event) => setConfirmKey(event.target.value)} /></label><p className="inline-note">Applying a new key revokes every other operator session.</p><button className="button" disabled={busy === "access"}>{busy === "access" ? "Changing…" : "Change Access Key"}</button></form></Modal>}

    {kernelOpen && <Modal title="Kernel → Volt token" eyebrow="SECURITY" className="narrow" dirty={Boolean(kernelToken || kernelTokenConfirm)} onClose={closeKernel} footer={<button className="button" form="kernel-form" disabled={busy === "kernel"}>{busy === "kernel" ? "Saving…" : "Replace token"}</button>}><form id="kernel-form" className="modal-body form-grid" onSubmit={saveKernel}><p className="inline-note">Set the same VOLT_KERNEL_TOKEN in Kernel Settings. The current value remains hidden.</p><label className="control-label">New VOLT_KERNEL_TOKEN<input data-autofocus type="password" required minLength={32} autoComplete="new-password" value={kernelToken} onChange={(event) => setKernelToken(event.target.value)} /></label><label className="control-label">Repeat token<input type="password" required minLength={32} autoComplete="new-password" value={kernelTokenConfirm} onChange={(event) => setKernelTokenConfirm(event.target.value)} /></label></form></Modal>}

    {kernelServiceOpen && <Modal title="Volt → Kernel token" eyebrow="SECURITY" className="narrow" dirty={Boolean(kernelServiceToken || kernelServiceConfirm)} onClose={closeKernelService} footer={<button className="button" form="kernel-service-form" disabled={busy === "kernel-service"}>{busy === "kernel-service" ? "Validating…" : "Validate and replace"}</button>}><form id="kernel-service-form" className="modal-body form-grid" onSubmit={saveKernelService}><p className="inline-note">Enter the KERNEL_SERVICE_TOKEN accepted by Kernel Register. Volt verifies it before replacing the saved credential.</p><label className="control-label">New KERNEL_SERVICE_TOKEN<input data-autofocus type="password" required minLength={24} autoComplete="new-password" value={kernelServiceToken} onChange={(event) => setKernelServiceToken(event.target.value)} /></label><label className="control-label">Repeat token<input type="password" required minLength={24} autoComplete="new-password" value={kernelServiceConfirm} onChange={(event) => setKernelServiceConfirm(event.target.value)} /></label></form></Modal>}

    {trashConfirmOpen && trashSettings && <ConfirmDialog title="Shorten trash retention?" body={<p>Entities deleted more than {trashRetentionInput} {Number(trashRetentionInput) === 1 ? "day" : "days"} ago will be permanently erased immediately. This cannot be undone.</p>} confirmLabel="Save and delete expired" busy={busy === "trash-retention"} danger onClose={() => { if (busy !== "trash-retention") setTrashConfirmOpen(false); }} onConfirm={() => void commitTrashRetention(Number(trashRetentionInput))} />}

    {restoreOpen && <Modal title="Restore Volt" eyebrow="REPLACE RESTORE" className="narrow" dirty={Boolean(restoreFile)} onClose={closeRestore} footer={<><button className="button ghost" onClick={closeRestore}>Cancel</button><button className="button danger-button" disabled={busy === "restore" || !inspection || restorePhrase !== "RESTORE"} onClick={restore}>{busy === "restore" ? "Restoring…" : "Replace state"}</button></>}><div className="modal-body restore-body"><p>Select a trusted ZIP snapshot. After verification, all local entries, revisions, settings, and audit events will be replaced, and operator sessions will be closed. A completed restore cannot be undone; the previous state can only be recovered from a separate backup created beforehand.</p><label className="button secondary file-button align-start">Select ZIP<input data-autofocus type="file" accept=".zip,application/zip" onChange={(event) => inspect(event.target.files?.[0] ?? null)} /></label>{inspection && <><dl><div><dt>File</dt><dd>{inspection.filename}</dd></div><div><dt>Size</dt><dd>{inspection.bytes.toLocaleString("en-US")} bytes</dd></div><div><dt>Created</dt><dd>{formatDate(inspection.manifest.created_at)}</dd></div><div><dt>Version</dt><dd>{inspection.manifest.source_version}</dd></div><div><dt>Entries</dt><dd>{inspection.manifest.files["data/entries.jsonl"]?.records ?? 0}</dd></div></dl><label className="control-label">Archive Access Key (required when recovering into a new vault)<input type="password" autoComplete="off" value={restoreKey} onChange={(event) => setRestoreKey(event.target.value)} /></label><label className="control-label">Enter RESTORE<input value={restorePhrase} onChange={(event) => setRestorePhrase(event.target.value)} /></label></>}</div></Modal>}

    {vaultRestoreOpen && <Modal title="Restore personal.volt" eyebrow="REPLACE RESTORE" className="narrow" dirty={Boolean(vaultRestoreFile)} onClose={closeVaultRestore} footer={<><button className="button ghost" onClick={closeVaultRestore}>Cancel</button><button className="button danger-button" disabled={busy === "vault-restore" || !vaultInspection || !vaultRestoreKey || vaultRestorePhrase !== "RESTORE"} onClick={restoreVault}>{busy === "vault-restore" ? "Restoring…" : "Replace state"}</button></>}><div className="modal-body restore-body"><p>Select a trusted personal.volt file. After verification and unlock, its entries, revisions, user settings, and audit events replace the current local state. The current server Access Key and service tokens remain unchanged; all operator sessions and Shared links are closed.</p><label className="button secondary file-button align-start">Select personal.volt<input data-autofocus type="file" accept=".volt,application/vnd.exocortex.volt,application/x-sqlite3,application/octet-stream" onChange={(event) => inspectVault(event.target.files?.[0] ?? null)} /></label>{vaultInspection && <><dl><div><dt>File</dt><dd>{vaultInspection.filename}</dd></div><div><dt>Size</dt><dd>{vaultInspection.bytes.toLocaleString("en-US")} bytes</dd></div><div><dt>Created</dt><dd>{formatDate(vaultInspection.info.created_at)}</dd></div><div><dt>Format</dt><dd>personal.volt v{vaultInspection.info.format_version}</dd></div><div><dt>Schema</dt><dd>{vaultInspection.info.schema_version}</dd></div></dl><label className="control-label">Access Key for this personal.volt<input type="password" required autoComplete="off" value={vaultRestoreKey} onChange={(event) => setVaultRestoreKey(event.target.value)} /></label><label className="control-label">Enter RESTORE<input value={vaultRestorePhrase} onChange={(event) => setVaultRestorePhrase(event.target.value)} /></label></>}</div></Modal>}


  </>;
}
