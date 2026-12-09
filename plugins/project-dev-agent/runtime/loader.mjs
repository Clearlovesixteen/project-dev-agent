// 运行时启动器只负责解压并校验版本化资产，业务逻辑位于用户缓存目录。
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { mkdir, readFile, rename, rm, lstat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const VERSION = "0.16.6";
const ARCHIVE_SHA256 = "f6b53bcacd247b9c56d1e8be14fbc3f6862239477d0d3a82689f7b662e8114be";
const RUNTIME_FILES = ["cli.mjs","hooks.mjs","symbol-index.mjs","behavior-reporter.mjs","playwright-reporter.mjs"];
const FILE_PROOFS = {"cli.mjs":{"size":1947298,"sha256":"98cc91c261cb3f2ac5831bcc0e5dfb7c39bef16f6fa0380dbefe73f7e6e2587b"},"hooks.mjs":{"size":836206,"sha256":"c40550fd04e756c9ecb5e22e9d72165f0b8681cab27f84223ee70b2b4a0c9992"},"symbol-index.mjs":{"size":627095,"sha256":"037e84c9b24f0858c15f648601093768ef6eb1a4c11d59aabb5bddd4332b263b"},"behavior-reporter.mjs":{"size":516,"sha256":"6a7d3c760b7bbb2aa10bde17a8a51830572cfa95f83457dd654fe7da89570f50"},"playwright-reporter.mjs":{"size":1065,"sha256":"3332faf47223a690e6293b9a78509afe6ae3f04309862f9c8d98f708097e6730"}};

function readField(buffer, start, length) {
  return buffer.subarray(start, start + length).toString("utf8").replace(/\0.*$/, "");
}

function parseTar(buffer) {
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const name = readField(header, 0, 100);
    const sizeText = readField(header, 124, 12).trim();
    const size = Number.parseInt(sizeText || "0", 8);
    if (!name || !Number.isSafeInteger(size) || size < 0) throw new Error("运行包 tar 头无效");
    if (isAbsolute(name) || name.split("/").includes("..")) throw new Error("运行包包含越界路径");
    const start = offset + 512;
    const end = start + size;
    if (end > buffer.length) throw new Error("运行包内容不完整");
    if (RUNTIME_FILES.includes(name)) files.set(name, buffer.subarray(start, end));
    offset = start + Math.ceil(size / 512) * 512;
  }
  if (files.size !== RUNTIME_FILES.length) throw new Error("运行包缺少运行时文件");
  return files;
}

export async function ensureRuntime(importMetaUrl) {
  const pluginRoot = resolve(dirname(fileURLToPath(importMetaUrl)), "..");
  const archivePath = join(pluginRoot, "runtime/runtime-bundle.tgz");
  const archive = await readFile(archivePath);
  const digest = createHash("sha256").update(archive).digest("hex");
  if (digest !== ARCHIVE_SHA256) throw new Error("运行包校验失败");

  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const cacheRoot = join(codexHome, "cache", "project-dev-agent", "runtime", VERSION, ARCHIVE_SHA256);
  const marker = join(cacheRoot, ".complete"), stampsPath = join(cacheRoot, ".verified.json");
  const sha = data => createHash("sha256").update(data).digest("hex");
  // 每次仅比较文件身份、大小和纳秒级时间。旧缓存或元数据变化时重新核验实际内容。
  const stamp = async path => {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile()) return null;
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
  };
  const inspect = async () => {
    let saved = {};
    try { saved = JSON.parse(await readFile(stampsPath, "utf8")) ?? {}; } catch { /* 旧缓存需逐文件核验。 */ }
    const stamps = {}, invalid = [];
    for (const name of RUNTIME_FILES) {
      const path = join(cacheRoot, name), proof = FILE_PROOFS[name];
      try {
        const current = await stamp(path);
        if (current && (saved[name] === current || (BigInt(proof.size) === (await lstat(path, { bigint: true })).size
          && sha(await readFile(path)) === proof.sha256 && current === await stamp(path)))) { stamps[name] = current; continue; }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      invalid.push(name);
    }
    return { invalid, stamps, changed: JSON.stringify(saved) !== JSON.stringify(stamps) };
  };
  // 同一摘要的并发修复只会写入相同字节；原子替换单个受损文件，长驻会话的目录始终存在。
  await mkdir(cacheRoot, { recursive: true });
  const replaceFile = async (target, data) => {
    const tmp = join(cacheRoot, ".repair-" + randomUUID());
    try { await writeFile(tmp, data, { flag: "wx", mode: 0o600 }); await rename(tmp, target); }
    finally { await rm(tmp, { force: true }); }
  };
  let result = await inspect();
  if (result.invalid.length) {
    const files = parseTar(gunzipSync(archive));
    for (const name of result.invalid) {
      const data = files.get(name), proof = FILE_PROOFS[name];
      if (data.length !== proof.size || sha(data) !== proof.sha256) throw new Error("运行文件校验失败：" + name);
      try { await replaceFile(join(cacheRoot, name), data); }
      catch (error) {
        // Windows 占用或并发写入只在另一个进程已完成相同修复时视作成功。
        if ((await inspect()).invalid.includes(name)) throw error;
      }
    }
    // 另一个修复进程可能在读取校验期间恰好完成 rename。再次稳定读取即可确认同一份字节。
    for (let attempt = 0; attempt < 4; attempt++) {
      result = await inspect();
      if (!result.invalid.length) break;
    }
    if (result.invalid.length) throw new Error("运行时缓存修复不完整：" + result.invalid.join(", "));
  }
  if (result.changed) await replaceFile(stampsPath, JSON.stringify(result.stamps));
  if ((await readFile(marker, "utf8").catch(() => "")).trim() !== ARCHIVE_SHA256)
    await replaceFile(marker, ARCHIVE_SHA256 + "\n");
  return { pluginRoot, runtimeRoot: cacheRoot };
}

export function runtimeImport(runtimeRoot, name) {
  return pathToFileURL(join(runtimeRoot, name)).href;
}
