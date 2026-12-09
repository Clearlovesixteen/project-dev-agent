import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

// 仅预加载到隔离测试子进程，模拟 Windows 在两个读取者之间暂时拒绝原子替换。
const rename = fs.rename;
const remaining = new Map([["cli.mjs", "EPERM"], [".verified.json", "EACCES"], [".complete", "EBUSY"]]);
fs.rename = async (from, to) => {
  if (typeof from === "string" && typeof to === "string" && basename(from).startsWith(".repair-")) {
    const name = basename(to), code = remaining.get(name);
    if (code) {
      if (process.env.PDA_FIXTURE_PERSISTENT_LOCK !== "1") remaining.delete(name);
      throw Object.assign(new Error("fixture: shared file " + name), { code });
    }
  }
  return rename(from, to);
};
syncBuiltinESMExports();
