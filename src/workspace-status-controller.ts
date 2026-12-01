import { diagnosticContext } from "./diagnostic-context";
import { errorDetails } from "./diagnostic-error";
import type { Diagnostic, DiagnosticFields } from "./diagnostics";
import type { OrcaClient } from "./orca/client";
import {
  getWorkspaceStatus,
  type OrcaSnapshot,
  type OrcaWorkspace,
} from "./orca/model";
import type { WorkspaceMonitor } from "./orca/monitor";
import {
  allReferences,
  referenceSet,
  type SavedReference,
  type WorkspaceReferences,
} from "./orca/workspace-references";
import type { PluginSettings } from "./plugin-settings";
import { WorkspaceButtons, type WorkspaceKey } from "./workspace-buttons";
import {
  WorkspaceGesture,
  type WorkspaceGestureKind,
} from "./workspace-gesture";
import { workspaceIdentity } from "./workspace-identity";
import { normalizeControlId } from "./workspace-selections";

export type ButtonWorkspace = {
  workspaceId: string;
  workspaceName: string;
  instanceId?: string;
  hostId?: string;
};
export type WorkspaceButtonSettings = {
  workspaceButtonVersion?: number;
  workspace?: ButtonWorkspace;
  reference?: SavedReference;
  controlId?: string;
};
type Key = WorkspaceKey & {
  device?: { id: string; isConnected?: boolean };
  getSettings(): Promise<WorkspaceButtonSettings>;
  setSettings(settings: WorkspaceButtonSettings): Promise<void>;
};
type LinkResult = {
  workspaceId: string;
  workspaceName: string;
  requested: string[];
  unconfirmed: { url: string; reason: string }[];
  notRequested: string[];
  cancelled: boolean;
  inProgress: boolean;
  total: number;
};
type Binding = {
  bindingId: number;
  operationId?: number;
  phase?: string;
  key: Key;
  settings: WorkspaceButtonSettings;
  gesture: WorkspaceGesture;
  ready: boolean;
  initializing?: boolean;
  retryInitialization?: boolean;
  runtimeId?: string;
  monitorFailed?: boolean;
  stop?: () => void;
  pending?: WorkspaceButtonSettings;
  feedbackTimer?: ReturnType<typeof setTimeout>;
  error?: string;
  notice?: string;
  operating?: WorkspaceGestureKind;
  unassigning?: Promise<void>;
  pressReady?: boolean;
  linkResult?: LinkResult;
};
type Client = Pick<
  OrcaClient,
  "selectedWorkspace" | "snapshot" | "references" | "focusWorkspace"
>;
const settingsJson = (value: unknown) =>
  JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
const same = (a: unknown, b: unknown) => settingsJson(a) === settingsJson(b);
const matchesAssignment = (saved: ButtonWorkspace, selected: ButtonWorkspace) =>
  saved.workspaceId === selected.workspaceId &&
  (saved.hostId ?? "local") === (selected.hostId ?? "local") &&
  (!saved.instanceId || saved.instanceId === selected.instanceId);
const targetFields = (s: WorkspaceButtonSettings) => [
  s.workspaceButtonVersion,
  s.workspace,
  s.reference,
];
const savedWorkspace = (value: unknown): value is ButtonWorkspace =>
  !!value &&
  typeof value === "object" &&
  "workspaceId" in value &&
  typeof value.workspaceId === "string" &&
  !!value.workspaceId &&
  "workspaceName" in value &&
  typeof value.workspaceName === "string";
const workspaceMissing = (
  assignment: ButtonWorkspace,
  snapshot: OrcaSnapshot | null,
): boolean => {
  const hostId = assignment.hostId ?? "local";
  if (
    snapshot?.truncated !== false ||
    snapshot.omittedHosts !== false ||
    !snapshot.hostIds?.includes(hostId)
  )
    return false;
  const rows = snapshot.workspaces.filter(
    (row) => row.id === assignment.workspaceId,
  );
  if (!rows.length) return true;
  const row = rows[0];
  return (
    rows.length === 1 &&
    row?.hostId === hostId &&
    !!assignment.instanceId &&
    !!row.instanceId &&
    row.instanceId !== assignment.instanceId
  );
};

export class WorkspaceStatusController {
  private readonly bindings = new Map<string, Binding>();
  private readonly deviceConnections = new Map<string, boolean>();
  private bindingSequence = 0;
  private operationSequence = 0;
  private readonly buttons: WorkspaceButtons;
  private navigationVersion = 0;
  private registering = false;
  private readonly saves = new Map<string, Promise<void>>();
  constructor(
    private readonly monitor: WorkspaceMonitor,
    private readonly client: Client,
    private readonly readGlobal: () => Promise<PluginSettings>,
    private readonly openUrl: (url: string) => Promise<void>,
    private readonly report: (id: string, message: string) => void,
    private readonly beginNavigation: () => () => boolean = () => {
      const revision = ++this.navigationVersion;
      return () => revision === this.navigationVersion;
    },
    private readonly diagnostic: Diagnostic = () => {},
  ) {
    this.buttons = new WorkspaceButtons(monitor, client, report);
  }

  async bind(key: Key, settings: WorkspaceButtonSettings): Promise<void> {
    const previous = this.bindings.get(key.id);
    if (
      previous &&
      previous.key === key &&
      (previous.ready || previous.initializing) &&
      (same(previous.pending, settings) || same(previous.settings, settings))
    )
      return;
    this.unbind(key.id);
    const b: Binding = {
      bindingId: ++this.bindingSequence,
      key,
      settings: structuredClone(settings),
      ready: false,
      gesture: new WorkspaceGesture(
        (kind, current) => {
          const operationId = ++this.operationSequence;
          return diagnosticContext.run(
            { actionId: key.id, bindingId: b.bindingId, operationId },
            () => this.execute(b, kind, current, operationId),
          );
        },
        (message) => this.feedback(b, message),
        (event, fields) => this.trace(b, event, fields),
      ),
    };
    this.bindings.set(key.id, b);
    this.trace(b, "workspace.binding.created", {
      assigned: !!settings.workspace,
    });
    this.draw(b);
    b.stop = this.monitor.subscribe((state) => {
      if (state.error) {
        if (!b.monitorFailed) this.trace(b, "workspace.monitor.failed");
        b.gesture.cancel();
        b.monitorFailed = true;
        this.feedback(b, "取得失敗");
        return;
      }
      if (!state.snapshot) return;
      // 再起動後も保存済み割当を使う。環境変更の警告は中止した操作にだけ出す。
      if (b.runtimeId && b.runtimeId !== state.snapshot.runtimeId) {
        const interrupted = b.gesture.cancel();
        this.trace(b, "workspace.runtime.changed", {
          previousRuntimeId: b.runtimeId,
          nextRuntimeId: state.snapshot.runtimeId,
          interrupted,
        });
        if (interrupted) this.feedback(b, "環境変更・再操作", true);
        else if (b.monitorFailed) this.feedback(b);
      } else if (b.monitorFailed) this.feedback(b);
      if (b.monitorFailed) this.trace(b, "workspace.monitor.recovered");
      b.monitorFailed = false;
      b.runtimeId = state.snapshot.runtimeId;
      if (b.retryInitialization && !state.fromCache) void this.initialize(b);
      void this.unassignMissing(b);
    });
    await this.initialize(b);
  }
  private async initialize(b: Binding): Promise<void> {
    if (!this.current(b) || b.initializing) return;
    b.initializing = true;
    b.retryInitialization = false;
    const settings = b.settings;
    try {
      if (settings.workspaceButtonVersion !== 1) {
        const legacyId =
          typeof settings.controlId === "string" && settings.controlId.trim()
            ? normalizeControlId(settings.controlId)
            : undefined;
        let legacy: unknown;
        if (legacyId) {
          try {
            legacy = (await this.readGlobal()).workspaceSelections?.[legacyId];
          } catch (error) {
            // 未保存の読込失敗だけを再試行し、保存結果不明は自動再試行しない。
            b.retryInitialization = true;
            throw error;
          }
        }
        if (!this.current(b)) return;
        const next = { ...settings, workspaceButtonVersion: 1 };
        delete next.controlId;
        if (!savedWorkspace(next.workspace) && savedWorkspace(legacy))
          next.workspace = { ...legacy };
        await this.save(b, next, () => this.current(b));
      }
      if (this.current(b)) {
        b.ready = true;
        this.trace(b, "workspace.binding.ready");
      }
    } catch (error) {
      this.fail(b, error, "保存失敗");
    } finally {
      b.initializing = false;
      void this.unassignMissing(b);
    }
  }
  private unassignMissing(b: Binding): Promise<void> {
    if (b.unassigning) return b.unassigning;
    const assignment = b.settings.workspace;
    const state = this.monitor.state;
    if (
      !this.current(b) ||
      !b.ready ||
      b.initializing ||
      b.operating === "long" ||
      !savedWorkspace(assignment) ||
      state.error ||
      state.fromCache ||
      !workspaceMissing(assignment, state.snapshot)
    )
      return Promise.resolve();
    // 削除された対象への保留操作を中止する。別WSの長押し登録は優先する。
    b.gesture.cancel();
    if (b.operating) return Promise.resolve();
    b.operating = "unassign";
    this.feedback(b, "割当を解除中");
    const runtimeId = state.snapshot?.runtimeId;
    let verified = true;
    const current = () => {
      const latest = this.monitor.state;
      return (
        verified &&
        this.current(b) &&
        same(b.settings.workspace, assignment) &&
        !latest.error &&
        !latest.fromCache &&
        latest.snapshot?.runtimeId === runtimeId &&
        workspaceMissing(assignment, latest.snapshot)
      );
    };
    const next = { ...b.settings };
    delete next.workspace;
    delete next.reference;
    const pending = this.save(b, next, current, async () => {
      // 保存直前にも一覧を再取得し、一時的な欠落だけで割当を消さない。
      const check = await this.client.snapshot();
      verified =
        check.runtimeId === runtimeId && workspaceMissing(assignment, check);
    })
      .then(() => {
        if (!this.current(b)) return;
        if (!b.settings.workspace) {
          b.notice = undefined;
          b.pressReady = false;
          this.feedback(b);
        } else if (!b.monitorFailed) {
          this.feedback(b);
        }
      })
      .catch((error: unknown) => this.fail(b, error, "保存失敗"))
      .finally(() => {
        b.operating = undefined;
        b.unassigning = undefined;
      });
    b.unassigning = pending;
    return pending;
  }
  unbind(id: string): void {
    const b = this.bindings.get(id);
    this.bindings.delete(id);
    if (b)
      this.trace(b, "workspace.binding.removed", {
        interrupted: b.gesture.cancel(),
      });
    b?.stop?.();
    clearTimeout(b?.feedbackTimer);
    this.buttons.unbind(id);
  }
  disconnect(deviceId: string): void {
    this.deviceConnections.set(deviceId, false);
    for (const [id, b] of this.bindings)
      if (b.key.device?.id === deviceId) this.unbind(id);
  }
  connect(deviceId: string): void {
    this.deviceConnections.set(deviceId, true);
  }
  private deviceConnected(key: Key): boolean {
    return key.device
      ? (this.deviceConnections.get(key.device.id) ??
          key.device.isConnected !== false)
      : true;
  }
  down(id: string): void {
    const b = this.bindings.get(id);
    const reason = !b
      ? "unbound"
      : !b.ready
        ? "not-ready"
        : !this.deviceConnected(b.key)
          ? "disconnected"
          : b.operating
            ? "busy"
            : undefined;
    if (reason) {
      const fields = {
        reason,
        operating: b?.operating,
      };
      if (b) this.trace(b, "workspace.input.ignored", fields);
      else
        this.diagnostic("workspace.input.ignored", { actionId: id, ...fields });
      return;
    }
    if (!b) return;
    this.trace(b, "workspace.input.accepted");
    try {
      this.buttons.assertReady(id);
      b.pressReady = true;
    } catch {
      b.pressReady = false;
    }
    b.gesture.down();
  }
  up(id: string): void {
    this.bindings.get(id)?.gesture.up();
  }
  private current(b: Binding): boolean {
    return this.bindings.get(b.key.id) === b && this.deviceConnected(b.key);
  }
  private trace(
    b: Binding,
    event: string,
    fields: DiagnosticFields = {},
  ): void {
    this.diagnostic(event, {
      actionId: b.key.id,
      deviceId: b.key.device?.id,
      bindingId: b.bindingId,
      operationId: b.operationId,
      workspaceId: b.settings.workspace?.workspaceId,
      instanceId: b.settings.workspace?.instanceId,
      hostId: b.settings.workspace?.hostId,
      runtimeId: b.runtimeId,
      ready: b.ready,
      connected: this.deviceConnected(b.key),
      sdkConnected: b.key.device?.isConnected,
      phase: b.phase,
      ...fields,
    });
  }
  private draw(b: Binding): void {
    this.buttons.bind(
      b.key,
      savedWorkspace(b.settings.workspace) ? b.settings.workspace : {},
    );
  }
  private feedback(b: Binding, message?: string, temporary = false): void {
    if (!this.current(b)) return;
    b.phase = message ?? "idle";
    this.trace(b, "workspace.feedback");
    clearTimeout(b.feedbackTimer);
    this.buttons.feedback(b.key.id, message);
    if (temporary) {
      b.feedbackTimer = setTimeout(() => this.feedback(b), 1800);
      b.feedbackTimer.unref?.();
    }
  }
  private fail(b: Binding, error: unknown, category = "取得失敗"): void {
    this.trace(b, "workspace.error", { category, ...errorDetails(error) });
    if (!this.current(b)) return;
    const message =
      error instanceof Error ? error.message : "Orca の情報を取得できません。";
    b.error = message;
    this.report(b.key.id, message);
    this.feedback(
      b,
      /未割当/u.test(message)
        ? "長押しで登録"
        : (/保存結果不明|関連先なし|選択先消失|関連先が複数/u.exec(
            message,
          )?.[0] ?? category),
    );
    void b.key.showAlert();
  }
  async unassign(id: string, revision: string): Promise<void> {
    const b = this.bindings.get(id);
    if (!b?.ready || !this.current(b) || b.operating) return;
    if (!savedWorkspace(b.settings.workspace)) return;
    if (revision !== settingsJson(targetFields(b.settings))) {
      this.fail(
        b,
        new Error("割当が変わりました。対象を確認してから解除してください。"),
        "保存失敗",
      );
      return;
    }
    b.gesture.cancel();
    b.operating = "unassign";
    b.notice = undefined;
    try {
      await this.clearAssignment(b, () => this.current(b));
    } catch (error) {
      this.fail(b, error, "保存失敗");
    } finally {
      b.operating = undefined;
    }
  }

  private async clearAssignment(
    b: Binding,
    current: () => boolean,
  ): Promise<void> {
    if (!savedWorkspace(b.settings.workspace)) {
      this.feedback(b);
      return;
    }
    this.feedback(b, "割当を解除中");
    await this.save(b, { workspaceButtonVersion: 1 }, current);
    if (current() && !b.settings.workspace) {
      b.notice = "割当を解除しました。";
      this.feedback(b);
    }
  }

  private save(
    b: Binding,
    next: WorkspaceButtonSettings,
    current: () => boolean,
    validate?: () => Promise<void>,
    peer?: { binding: Binding; next: WorkspaceButtonSettings },
  ): Promise<void> {
    const ids = [b.key.id, ...(peer ? [peer.binding.key.id] : [])];
    const previous = ids.map((id) => this.saves.get(id)?.catch(() => {}));
    const pending = Promise.all(previous).then(() =>
      this.performSave(
        [{ binding: b, next }, ...(peer ? [peer] : [])],
        current,
        validate,
      ),
    );
    for (const id of ids) this.saves.set(id, pending);
    const cleanup = () => {
      for (const id of ids) {
        if (this.saves.get(id) === pending) this.saves.delete(id);
      }
    };
    void pending.then(cleanup, cleanup);
    return pending;
  }

  private async performSave(
    changes: readonly { binding: Binding; next: WorkspaceButtonSettings }[],
    current: () => boolean,
    validate?: () => Promise<void>,
  ): Promise<void> {
    const stages: {
      binding: Binding;
      latest: WorkspaceButtonSettings;
      value: WorkspaceButtonSettings;
      confirmed?: WorkspaceButtonSettings;
    }[] = [];
    if (!current()) return;
    for (const { binding, next } of changes) {
      const latest = await binding.key.getSettings();
      if (!current()) return;
      if (!same(targetFields(latest), targetFields(binding.settings)))
        throw new Error("ボタン設定が変わりました。もう一度操作してください。");
      const value = {
        ...latest,
        workspaceButtonVersion: next.workspaceButtonVersion,
      };
      delete value.controlId;
      if (next.workspace) value.workspace = next.workspace;
      else delete value.workspace;
      if (next.reference) value.reference = next.reference;
      else delete value.reference;
      stages.push({ binding, latest, value });
    }
    if (validate) await validate();
    if (!current()) return;

    const attempted: typeof stages = [];
    try {
      for (const stage of stages) {
        const { binding, value } = stage;
        if (attempted.length) {
          const latest = await binding.key.getSettings();
          if (!current()) throw new Error("登録操作を中止しました。");
          if (!same(latest, stage.latest))
            throw new Error(
              "ボタン設定が変わりました。もう一度操作してください。",
            );
        }
        binding.pending = value;
        attempted.push(stage);
        await binding.key.setSettings(value);
        stage.confirmed = await binding.key.getSettings();
        if (!same(targetFields(stage.confirmed), targetFields(value))) {
          // 入れ替えでは読み戻した値が古い可能性もあるため、復元前に全書込先を再確認する。
          if (stages.length === 1) attempted.pop();
          throw new Error(
            "割当の保存を確認できません。設定を更新して確認してください。",
          );
        }
        if (!current()) throw new Error("登録操作を中止しました。");
      }
      for (const { binding, confirmed } of stages) {
        if (!confirmed) continue;
        if (!same(binding.settings.workspace, confirmed.workspace)) {
          binding.linkResult = undefined;
          binding.pressReady = false;
        }
        binding.settings = confirmed;
        binding.error = undefined;
        this.draw(binding);
      }
    } catch (error) {
      let restoreFailed = false;
      for (const { binding, value, latest } of attempted.reverse()) {
        try {
          const actual = await binding.key
            .getSettings()
            .catch((readError: unknown) => {
              if (stages.length === 1 && this.current(binding)) return value;
              throw readError;
            });
          if (same(targetFields(actual), targetFields(latest))) continue;
          if (!same(targetFields(actual), targetFields(value)))
            throw new Error();
          const restored = { ...actual };
          for (const field of [
            "workspaceButtonVersion",
            "workspace",
            "reference",
            "controlId",
          ] as const) {
            if (field in latest)
              Object.assign(restored, { [field]: latest[field] });
            else delete restored[field];
          }
          binding.pending = restored;
          await binding.key.setSettings(restored);
          if (
            !same(
              targetFields(await binding.key.getSettings()),
              targetFields(latest),
            )
          )
            throw new Error();
        } catch {
          restoreFailed = true;
          // 後のキーの状態が不明なまま先のキーを戻すと、移動対象が両方から消え得る。
          break;
        }
      }
      if (restoreFailed) {
        const message =
          "保存結果不明：元の割当の復元を確認できません。キーのあるページを開き直してください。";
        for (const { binding } of attempted) {
          binding.ready = false;
          binding.error = message;
          this.feedback(binding, "保存結果不明");
        }
        throw new Error(message);
      }
      throw error;
    } finally {
      for (const { binding } of stages) binding.pending = undefined;
    }
  }
  private async execute(
    b: Binding,
    kind: WorkspaceGestureKind,
    gestureCurrent: () => boolean,
    operationId: number,
  ): Promise<void> {
    if (b.operating) return;
    b.operating = kind;
    b.notice = undefined;
    if (kind === "double") {
      b.linkResult = undefined;
      b.error = undefined;
    }
    const navigationCurrent =
      kind === "short" || kind === "double"
        ? this.beginNavigation()
        : () => true;
    let runtimeId = b.runtimeId;
    const current = () =>
      this.current(b) &&
      gestureCurrent() &&
      navigationCurrent() &&
      (kind === "unassign" ||
        (!this.monitor.state.error &&
          (!runtimeId ||
            !this.monitor.state.snapshot ||
            this.monitor.state.snapshot.runtimeId === runtimeId)));
    const started = Date.now();
    let failed = false;
    let registrationStarted = false;
    let source: Binding | undefined;
    b.operationId = operationId;
    this.trace(b, "workspace.gesture.started", { kind });
    try {
      if (!current()) return;
      if (kind === "unassign") {
        await this.clearAssignment(b, current);
        return;
      }
      if (kind === "long") {
        if (this.registering)
          throw new Error("別のキーで登録中です。完了後に長押ししてください。");
        this.registering = true;
        registrationStarted = true;
        this.feedback(b, "選択WSを取得中");
        const selected = await this.client.selectedWorkspace();
        if (!current()) return;
        if (runtimeId && selected.runtimeId !== runtimeId)
          throw new Error(
            "Orca の実行環境が変わりました。元の割当を維持します。",
          );
        runtimeId = selected.runtimeId;
        if (!current()) return;
        const next = {
          ...b.settings,
          workspaceButtonVersion: 1,
          workspace: {
            workspaceId: selected.workspace.id,
            workspaceName: selected.workspace.name,
            instanceId: selected.workspace.instanceId,
            hostId: selected.workspace.hostId,
          },
        };
        delete next.reference;
        const sources = [...this.bindings.values()].filter(
          (other) =>
            other !== b &&
            other.key.device?.id === b.key.device?.id &&
            savedWorkspace(other.settings.workspace) &&
            matchesAssignment(other.settings.workspace, next.workspace),
        );
        if (
          b.settings.workspace &&
          matchesAssignment(b.settings.workspace, next.workspace)
        )
          sources.length = 0;
        if (sources.length > 1)
          throw new Error(
            "同じWSが複数のキーに割当済みです。不要な割当を解除してから長押ししてください。",
          );
        source = sources[0];
        if (
          source &&
          (!source.ready || source.operating || !this.current(source))
        ) {
          source = undefined;
          throw new Error(
            "移動元のキーを操作中です。完了後に長押ししてください。",
          );
        }
        const transfer = source;
        if (transfer) {
          transfer.gesture.cancel();
          transfer.operating = "long";
          transfer.notice = undefined;
          this.feedback(transfer, "登録を保存中");
        }
        const transferCurrent = () =>
          current() && (!transfer || this.current(transfer));
        this.feedback(b, "登録を保存中");
        await this.save(
          b,
          next,
          transferCurrent,
          async () => {
            const check = await this.client.selectedWorkspace();
            if (
              check.runtimeId !== selected.runtimeId ||
              check.workspace.id !== selected.workspace.id ||
              check.workspace.instanceId !== selected.workspace.instanceId ||
              check.workspace.hostId !== selected.workspace.hostId
            )
              throw new Error(
                "選択WSまたは実行環境が変わりました。元の割当を維持します。",
              );
          },
          transfer
            ? {
                binding: transfer,
                next: {
                  workspaceButtonVersion: 1,
                  workspace: b.settings.workspace,
                  reference: b.settings.reference,
                },
              }
            : undefined,
        );
        if (transferCurrent()) {
          this.feedback(b, "登録完了", true);
          await b.key.showOk?.();
        }
        return;
      }
      if (!b.pressReady)
        throw new Error(
          b.settings.workspace
            ? "押した時点のキー表示を確認できません。表示後に押し直してください。"
            : "未割当：長押しで登録してください。",
        );
      this.buttons.assertReady(b.key.id);
      const assignment = b.settings.workspace;
      if (!savedWorkspace(assignment))
        throw new Error("未割当：長押しで登録してください。");
      this.feedback(b, kind === "short" ? "移動中" : "関連先を取得中");
      const snapshot = await this.client.snapshot();
      if (!current()) return;
      if (runtimeId && runtimeId !== snapshot.runtimeId)
        throw new Error("Orca の実行環境が変わりました。");
      runtimeId = snapshot.runtimeId;
      if (!current()) return;
      const workspace = this.checkWorkspace(assignment, snapshot.workspaces);
      if (kind === "short") {
        await this.client.focusWorkspace(
          assignment.workspaceId,
          current,
          undefined,
          snapshot.runtimeId,
          assignment.instanceId,
        );
        if (current()) {
          b.error = undefined;
          this.feedback(b);
        }
      } else {
        const data = await this.client.references(
          assignment.workspaceId,
          snapshot.runtimeId,
        );
        if (!current()) return;
        this.checkReferences(data, workspace);
        const refs = allReferences(data);
        if (!refs.length)
          throw new Error(
            "関連先なし：このWSにGitHubのPR / Issueがありません。",
          );
        const finalData = await this.client.references(
          assignment.workspaceId,
          snapshot.runtimeId,
        );
        if (!current()) return;
        this.checkReferences(finalData, workspace);
        if (referenceSet(allReferences(finalData)) !== referenceSet(refs))
          throw new Error(
            "関連先が変わりました。更新後にもう一度操作してください。",
          );
        // Validate the WS after the last reference response, including a recreated instance.
        const check = await this.client.snapshot();
        if (!current()) return;
        if (check.runtimeId !== snapshot.runtimeId)
          throw new Error("Orca の実行環境が変わりました。");
        this.checkReferences(
          finalData,
          this.checkWorkspace(assignment, check.workspaces),
        );
        const result: LinkResult = {
          workspaceId: assignment.workspaceId,
          workspaceName: assignment.workspaceName,
          requested: [],
          unconfirmed: [],
          notRequested: [],
          cancelled: false,
          inProgress: true,
          total: refs.length,
        };
        b.linkResult = result;
        this.feedback(b, "関連先を送信中");
        for (const [index, ref] of refs.entries()) {
          if (!current()) {
            result.notRequested = refs.slice(index).map((row) => row.url);
            break;
          }
          try {
            await this.openUrl(ref.url);
            result.requested.push(ref.url);
          } catch (error) {
            result.unconfirmed.push({
              url: ref.url,
              reason:
                error instanceof Error
                  ? error.message
                  : "起動要求の結果を確認できません。",
            });
          }
        }
        result.inProgress = false;
        result.cancelled = !current();
        if (this.current(b)) {
          b.notice = `${assignment.workspaceName}：関連先${refs.length}件中${result.requested.length}件の起動要求をブラウザーへ送信しました。`;
          if (result.unconfirmed.length || result.cancelled) {
            b.error = [
              b.notice,
              result.unconfirmed.length
                ? `${result.unconfirmed.length}件は要求の結果を確認できません。自動再送はしません。`
                : "",
              result.cancelled
                ? `操作を中止しました。${result.notRequested.length}件は未送信です。送信済みの要求は取り消していません。`
                : "",
            ]
              .filter(Boolean)
              .join(" ");
            this.report(b.key.id, b.error);
            this.feedback(
              b,
              result.unconfirmed.length ? "リンク結果不明" : "リンク送信中止",
            );
            await b.key.showAlert().catch(() => {});
          } else {
            b.error = undefined;
            if (current()) this.feedback(b, "関連先を開いた", true);
          }
        }
      }
    } catch (error) {
      failed = true;
      this.trace(b, "workspace.gesture.failed", {
        kind,
        ...errorDetails(error),
      });
      if (current())
        this.fail(
          b,
          error,
          kind === "unassign"
            ? "保存失敗"
            : kind === "long"
              ? "登録失敗"
              : "取得失敗",
        );
    } finally {
      this.trace(b, "workspace.gesture.finished", {
        kind,
        elapsedMs: Date.now() - started,
        outcome: !current()
          ? "cancelled"
          : failed
            ? "failed"
            : b.linkResult?.unconfirmed.length && kind === "double"
              ? "unconfirmed"
              : "completed",
        requested:
          kind === "double" ? b.linkResult?.requested.length : undefined,
        unconfirmed:
          kind === "double" ? b.linkResult?.unconfirmed.length : undefined,
        notRequested:
          kind === "double" ? b.linkResult?.notRequested.length : undefined,
      });
      if (registrationStarted) this.registering = false;
      if (source) {
        source.operating = undefined;
        if (source.ready) this.feedback(source);
        void this.unassignMissing(source);
      }
      b.operationId = undefined;
      b.operating = undefined;
      void this.unassignMissing(b);
    }
  }
  private checkReferences(
    data: WorkspaceReferences,
    workspace: OrcaWorkspace,
  ): void {
    if (
      data.workspaceId !== workspace.id ||
      (workspace.instanceId && data.instanceId !== workspace.instanceId) ||
      (workspace.hostId && data.hostId !== workspace.hostId)
    )
      throw new Error("関連先の対象WS・実体・実行ホストを確認できません。");
  }
  private checkWorkspace(
    assignment: ButtonWorkspace,
    rows: OrcaWorkspace[],
  ): OrcaWorkspace {
    const found = rows.filter((row) => row.id === assignment.workspaceId);
    const ws = found[0];
    if (
      found.length !== 1 ||
      !ws ||
      (assignment.instanceId && ws.instanceId !== assignment.instanceId) ||
      (assignment.hostId && ws.hostId !== assignment.hostId)
    )
      throw new Error(
        "割当先WSが消失または再作成されました。長押しで登録し直してください。",
      );
    return ws;
  }
  async view(id: string) {
    const b = this.bindings.get(id);
    if (!b) return undefined;
    const state = await this.monitor.refresh();
    await this.unassignMissing(b);
    if (!this.current(b)) return undefined;
    const assignment = b.settings.workspace;
    const revision = settingsJson(targetFields(b.settings));
    const ws = state.snapshot?.workspaces.find(
      (row) => row.id === assignment?.workspaceId,
    );
    const base = () => ({
      revision,
      notice: b.notice,
      linkResult: b.linkResult,
      workspaceName: ws?.name ?? assignment?.workspaceName ?? "未割当",
      workspace: assignment,
      workspaceIdentity: workspaceIdentity(
        assignment?.workspaceId,
        ws,
        state.snapshot?.workspaces,
      ),
      status: assignment ? getWorkspaceStatus(ws) : "unassigned",
      error: b.error ?? state.error,
      settings: b.settings,
      ready: b.ready && !b.operating,
    });
    if (!assignment || !state.snapshot || state.error)
      return { ...base(), references: [] };
    try {
      this.checkWorkspace(assignment, state.snapshot.workspaces);
      const data = await this.client.references(
        assignment.workspaceId,
        state.snapshot.runtimeId,
      );
      if (
        !this.current(b) ||
        revision !== settingsJson(targetFields(b.settings))
      )
        return undefined;
      const latest = this.monitor.state;
      if (
        latest.error ||
        !latest.snapshot ||
        latest.snapshot.runtimeId !== state.snapshot.runtimeId
      )
        return {
          ...base(),
          ready: false,
          status: "unknown",
          references: [],
          error:
            latest.error ??
            "Orcaの実行環境が変わりました。関連先を更新してください。",
        };
      this.checkReferences(
        data,
        this.checkWorkspace(assignment, latest.snapshot.workspaces),
      );
      const references = allReferences(data);
      return {
        ...base(),
        references,
        linkError: references.length
          ? undefined
          : "関連先なし：このWSにGitHubのPR / Issueがありません。",
      };
    } catch (error) {
      if (
        !this.current(b) ||
        revision !== settingsJson(targetFields(b.settings))
      )
        return undefined;
      return { ...base(), references: [], linkError: (error as Error).message };
    }
  }
}
