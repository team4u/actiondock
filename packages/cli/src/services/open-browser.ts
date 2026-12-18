import { spawn } from "node:child_process";

/**
 * 跨平台启动系统默认浏览器。
 * 依据子进程错误与退出状态判断是否唤起成功；短时门限内未退出或未确认则判定为未确认成功（返回 false），
 * 促使终端展示手动打开链接，避免伪称成功。
 */
export function launchSystemBrowser(
  url: string,
  spawnFn: typeof spawn = spawn,
  confirmationTimeoutMs = 1500
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      let command: string;
      let args: string[];

      if (process.platform === "darwin") {
        command = "open";
        args = [url];
      } else if (process.platform === "win32") {
        command = "rundll32.exe";
        args = ["url.dll,FileProtocolHandler", url];
      } else {
        command = "xdg-open";
        args = [url];
      }

      const proc = spawnFn(command, args, {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });

      let settled = false;
      const finish = (ok: boolean) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        }
      };

      proc.on("error", () => finish(false));
      proc.on("exit", (code) => finish(code === 0));

      // 仅有浏览器启动器在运行时，CLI 仍需等待结果或超时，才能给出手动访问地址。
      const timer = setTimeout(() => finish(false), confirmationTimeoutMs);

      if (typeof proc.unref === "function") {
        proc.unref();
      }
    } catch {
      resolve(false);
    }
  });
}
