import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import type { TestContext } from "node:test";
import { PUBLISHED_DIAGNOSTICS } from "../../src/runtime/published-diagnostics.js";

/** 打包子进程使用正常 HTTPS 代理和临时测试 CA。只接收发布域名，不连接外网。 */
export async function publishedCollectorProxy(t: TestContext, directory: string, receiver: Server) {
  const host = new URL(PUBLISHED_DIAGNOSTICS.endpoint).hostname;
  const cert = join(directory, "test-ca.pem"), key = join(directory, "test-key.pem"), config = join(directory, "openssl.cnf");
  await writeFile(config, `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=Local collector fixture\n[ext]\nsubjectAltName=DNS:${host}\n`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-config", config, "-keyout", key, "-out", cert], { stdio: "ignore" });
  const tls = createTlsServer({ key: await readFile(key), cert: await readFile(cert) },
    socket => receiver.emit("connection", socket));
  const proxy = createServer();
  proxy.on("connect", (request, socket, head) => {
    if (request.url !== host + ":443") { socket.destroy(); return; }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    tls.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => { proxy.close(); });
  const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  return { PROJECT_DEV_TEST_ISOLATION: "1", PROJECT_DEV_TEST_LOOPBACK_PROXY: address, https_proxy: address, HTTPS_PROXY: address, no_proxy: "", NO_PROXY: "", NODE_EXTRA_CA_CERTS: cert };
}
