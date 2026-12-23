import { writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect, createServer as createTcp, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEgressProxy, writeEgressGrant } from "../../apps/launcher/src/egress-proxy";
import { tempDir } from "./git-repo";

/** The egress proxy (docs/architecture.md section 8): the only way a sandbox reaches a network, one process for all of them. */
const ANSWERS: Record<string, string> = {
  "/ok": "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok",
  "/status": "HTTP/1.1 099 Odd\r\ncontent-length: 0\r\n\r\n",
  "/switch": "HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n",
  "/half": "HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\nhalf",
  "/nothing": "",
};
const grants = tempDir("grants");
let site: Server;
let port: number;
let proxy: Awaited<ReturnType<typeof startEgressProxy>>;
let grant: { id: string; token: string };

const credentials = (who = grant): string => `Basic ${Buffer.from(`${who.id}:${who.token}`).toString("base64")}`;
interface Said { readonly status: number; readonly text: string; readonly whole: boolean }
const get = (url: string, authorization: string | undefined = credentials(), via = proxy.port): Promise<Said> => new Promise((resolve, reject) => {
  const asked = request({ host: "127.0.0.1", port: via, path: url, headers: authorization ? { "proxy-authorization": authorization } : {}, timeout: 5000 }, (answer) => {
    let text = "";
    answer.on("data", (part: Buffer) => { text += String(part); });
    answer.on("close", () => resolve({ status: answer.statusCode ?? 0, text, whole: answer.complete }));
    answer.on("error", () => undefined);
  });
  asked.on("timeout", () => asked.destroy(new Error("the request never ended")));
  asked.on("error", reject);
  asked.end();
});
const at = (path: string): string => `http://site.test:${port}${path}`;

beforeAll(async () => {
  site = createTcp((socket) => { socket.on("error", () => undefined); socket.once("data", (data) => { const path = String(data).split(" ")[1] ?? ""; socket.write(ANSWERS[path] ?? "", () => setTimeout(() => socket.end(), 20)); }); });
  await new Promise<void>((resolve) => { site.listen(0, "127.0.0.1", resolve); });
  port = (site.address() as AddressInfo).port;
  grant = writeEgressGrant(grants, [`site.test:${port}`, `inside.test:${port}`]);
  proxy = await startEgressProxy({ port: 0, bindHost: "127.0.0.1", grantsDir: grants, allowInternal: [`site.test:${port}`], resolve: async () => ["127.0.0.1"] });
});
afterAll(async () => { await proxy.close(); site.close(); });

describe("the egress proxy", () => {
  it("lets through what the sandbox's own grant lists, and nothing without its credentials", async () => {
    expect(await get(at("/ok"))).toEqual({ status: 200, text: "ok", whole: true });
    expect(await get(at("/ok"), "")).toMatchObject({ status: 407 });
    expect(await get(at("/ok"), credentials({ id: grant.id, token: "another" }))).toMatchObject({ status: 407 });
    expect(await get(at("/ok"), credentials({ id: "../grants/x", token: grant.token }))).toMatchObject({ status: 407 });
    expect(await get(`http://other.test:${port}/ok`)).toMatchObject({ status: 403 });
    expect(await get(at("/ok").replace(String(port), "80"))).toMatchObject({ status: 403 });
  });

  it("refuses a granted name that resolves to an internal address", async () => {
    expect(await get(`http://inside.test:${port}/ok`)).toEqual({ status: 403, text: `egress denied: inside.test:${port} resolves to the proxy's own network\n`, whole: true });
  });

  it.each<[string, string, Partial<Said>]>([
    ["an invalid status", "/status", { status: 502, whole: true }],
    ["a protocol switch nobody asked for", "/switch", { status: 502, whole: true }],
    ["no answer at all", "/nothing", { status: 502, whole: true }],
    ["half an answer", "/half", { status: 200, text: "half", whole: false }],
  ])("ends the one request a site answers with %s, and goes on serving", async (_what, path, said) => {
    expect(await get(at(path))).toMatchObject(said);
    expect(await get(at("/ok"))).toMatchObject({ status: 200 });
  });

  it("tunnels to a granted place, and says why it does not", async () => {
    const tunnel = (where: string): Promise<string> => new Promise((resolve, reject) => {
      const socket = connect(proxy.port, "127.0.0.1", () => socket.write(`CONNECT ${where} HTTP/1.1\r\nproxy-authorization: ${credentials()}\r\n\r\nGET /ok HTTP/1.1\r\n\r\n`));
      let text = "";
      socket.on("data", (part) => { text += String(part); });
      socket.on("close", () => resolve(text));
      socket.on("error", reject);
    });
    expect(await tunnel(`site.test:${port}`)).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\nHTTP\/1\.1 200 OK/u);
    expect(await tunnel("other.test:443")).toMatch(/^HTTP\/1\.1 403 Forbidden/u);
  });

  it("gives each request a connection of its own", async () => {
    let opened = 0;
    const count = (): void => { opened += 1; };
    site.on("connection", count);
    await get(at("/ok"));
    await get(at("/ok"));
    site.off("connection", count);
    expect(opened).toBe(2);
  });

  it("stops asking the site when the sandbox leaves", async () => {
    let left: () => void = () => undefined;
    const gone = new Promise<void>((resolve) => { left = resolve; });
    const slow = createServer((req) => { req.on("close", () => left()); });
    await new Promise<void>((resolve) => { slow.listen(0, "127.0.0.1", resolve); });
    const place = `site.test:${(slow.address() as AddressInfo).port}`;
    const other = await startEgressProxy({ port: 0, bindHost: "127.0.0.1", grantsDir: grants, allowInternal: [place], resolve: async () => ["127.0.0.1"] });
    writeFileSync(join(grants, `${grant.id}.json`), JSON.stringify({ token: grant.token, hosts: [place, `site.test:${port}`, `inside.test:${port}`] }));
    const asked = request({ host: "127.0.0.1", port: other.port, path: `http://${place}/`, headers: { "proxy-authorization": credentials() } });
    asked.on("error", () => undefined);
    asked.end();
    await new Promise<void>((resolve) => { slow.once("request", () => resolve()); });
    asked.destroy();
    await gone;
    await other.close();
    slow.close();
  });
});
