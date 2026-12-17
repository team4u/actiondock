import type {
  CallOptions,
  OperationReceipt,
  ProcessAPI,
  ProcessControlInput,
  ProcessInfo,
  ProcessListInput,
  ProcessListResult,
  ProcessReadInput,
  ProcessRunInput,
  ProcessRunResult,
  ProcessStartInput,
  ProcessStartResult,
  ProcessStopInput,
  ProcessWriteInput,
  ReadResult,
} from "@actiondock/sdk";
import type { ProcessManager, ProcessOwner, RunDisposeOutcome } from "./process-manager";

/**
 * 绑定当前 ActionContext 上下文凭据与运行标识的 ProcessAPI 适配器实现。
 *
 * 核心保证：
 * - 自动注入当前运行上下文的归属所有者与运行标识。
 * - 跟踪 Run 生命周期终结时的资源清理。
 */
export class ContextProcessAPI implements ProcessAPI {
  private isDisposed = false;
  private onAbortHandler?: () => void;
  public readonly processManager: ProcessManager;
  public readonly owner: ProcessOwner;
  public readonly runId: string;
  public readonly signal?: AbortSignal;
  /** 是否为运行级作用域凭据：缺省时依据构造时是否显式传入 runId 判定 */
  public readonly runScoped: boolean;

  constructor(
    processManager: ProcessManager,
    owner: ProcessOwner,
    runId: string,
    signal?: AbortSignal,
    runScoped?: boolean
  ) {
    this.processManager = processManager;
    this.owner = owner;
    this.runId = runId;
    this.signal = signal;
    this.runScoped = runScoped ?? Boolean(runId);
    if (this.signal) {
      if (this.signal.aborted) {
        void this.dispose("failed");
      } else {
        this.onAbortHandler = () => {
          void this.dispose("failed");
        };
        this.signal.addEventListener("abort", this.onAbortHandler, { once: true });
      }
    }
  }

  /**
   * 底层进程管理器实例（协同入口的公开只读访问）。
   */
  public get manager(): ProcessManager {
    return this.processManager;
  }

  /**
   * 一次性运行外部命令。
   */
  async run(input: ProcessRunInput, call?: CallOptions): Promise<ProcessRunResult> {
    return this.processManager.run(this.owner, input, this.mergeCallOptions(call));
  }

  /**
   * 启动新的受管进程资源。
   * 记录创建运行标识，供运行收尾只清理本次创建且未交付的进程。
   */
  async start(input: ProcessStartInput, call?: CallOptions): Promise<ProcessStartResult> {
    return this.processManager.start(this.owner, input, this.mergeCallOptions(call), this.runId);
  }

  /**
   * 查看指定受管进程资源的状态快照。
   */
  async inspect(id: string, call?: CallOptions): Promise<ProcessInfo> {
    return this.processManager.inspect(this.owner, id, this.mergeCallOptions(call));
  }

  /**
   * 分页列出当前所有者可见的受管进程列表。
   */
  async list(input: ProcessListInput, call?: CallOptions): Promise<ProcessListResult> {
    return this.processManager.list(this.owner, input, this.mergeCallOptions(call));
  }

  /**
   * 向受管进程输入流写入原始字节数据。
   */
  async write(
    id: string,
    input: ProcessWriteInput,
    call?: CallOptions
  ): Promise<OperationReceipt> {
    return this.processManager.write(this.owner, id, input, this.mergeCallOptions(call));
  }

  /**
   * 查询指定请求标识的操作执行收据。
   */
  async operation(
    id: string,
    requestId: string,
    call?: CallOptions
  ): Promise<OperationReceipt> {
    return this.processManager.operation(
      this.owner,
      id,
      requestId,
      this.mergeCallOptions(call)
    );
  }

  /**
   * 按游标读取受管进程输出流。
   */
  async read(
    id: string,
    input: ProcessReadInput,
    call?: CallOptions
  ): Promise<ReadResult> {
    return this.processManager.read(this.owner, id, input, this.mergeCallOptions(call));
  }

  /**
   * 向受管进程发送结构化控制指令。
   */
  async control(
    id: string,
    input: ProcessControlInput,
    call?: CallOptions
  ): Promise<OperationReceipt> {
    return this.processManager.control(
      this.owner,
      id,
      input,
      this.mergeCallOptions(call)
    );
  }

  /**
   * 终止指定的受管进程资源。
   */
  async stop(
    id: string,
    input: ProcessStopInput,
    call?: CallOptions
  ): Promise<ProcessInfo> {
    return await this.processManager.stop(
      this.owner,
      id,
      input,
      this.mergeCallOptions(call)
    );
  }

  /**
   * 拦截 Action Run 生命周期终结，通知运行收尾监听器执行未交付进程的补偿清理。
   * outcome 缺省表示交付结果未知；取消与超时经中止信号视为失败。
   */
  async dispose(outcome?: RunDisposeOutcome): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;

    if (this.signal && this.onAbortHandler) {
      this.signal.removeEventListener("abort", this.onAbortHandler);
      this.onAbortHandler = undefined;
    }

    await this.processManager.notifyRunDisposed(this.runId, outcome);
  }

  /**
   * 合并上下文取消信号与单次调用选项中的取消信号。
   */
  private mergeCallOptions(call?: CallOptions): CallOptions | undefined {
    if (!this.signal && !call?.signal) {
      return call;
    }
    if (this.signal && !call?.signal) {
      return { ...call, signal: this.signal };
    }
    if (!this.signal && call?.signal) {
      return call;
    }

    // 两个信号同时存在时合成单一信号
    const combinedSignal = (AbortSignal as any).any
      ? (AbortSignal as any).any([this.signal, call!.signal])
      : call!.signal;

    return { ...call, signal: combinedSignal };
  }
}
