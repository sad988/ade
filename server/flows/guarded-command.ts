/** Runs check commands only when the machine has room, and once more when the kernel killed one for lack of memory. */
import type { MachineGuard } from "../machine-guard";
import type { FlowDeps } from "./context";
import { argvExe } from "../process-runner";

type RunCommand = FlowDeps["command"];

export function guardedCommand(run: RunCommand, guard: MachineGuard | undefined, log: FlowDeps["log"]): RunCommand {
  if (!guard) return run;
  return async (argv, options) => {
    // Git is light, and holding it back would only keep a flow from finishing.
    if (argvExe(argv) === "git") return run(argv, options);
    const attempt = async (divideBy: number) => {
      await guard.enter(options.signal, (reason) => log("warn", `"${argv.join(" ")}": ${reason}, đang chờ máy rảnh.`));
      const before = await guard.oomKills();
      const result = await run(argv, { ...options, env: { ...options.env, ...(await guard.env(divideBy)) } });
      // Another command may have been the one that was killed; a needless second run does no harm.
      return { result, killed: !result.ok && !options.signal.aborted && (await guard.oomKills()) > before };
    };
    const first = await attempt(1);
    if (!first.killed) return first.result;
    log("warn", `"${argv.join(" ")}" lỗi trong lúc hệ thống diệt tiến trình vì hết RAM; ADE chạy lại một lần với ít luồng hơn.`);
    const second = await attempt(2);
    if (!second.killed) return second.result;
    return { ...second.result, output: `${second.result.output}\nerror: the system killed a process for lack of memory during this run; the failure may not come from the code` };
  };
}
