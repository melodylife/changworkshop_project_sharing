/**
 * Read-only-ish CredentialStore backed by pi agent's auth.json.
 *
 * 这样 demo 可以直接复用 ~/.pi/agent/auth.json 里已经登录过的 provider，
 * 不需要把 key 复制到项目里。写入路径保留给 OAuth refresh；写回时保持 0600。
 */
import { chmod, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

const AUTH_FILE = path.join(homedir(), ".pi", "agent", "auth.json");

type AuthFile = Record<string, Credential>;

async function load(): Promise<AuthFile> {
  try {
    return JSON.parse(await readFile(AUTH_FILE, "utf8")) as AuthFile;
  } catch {
    return {};
  }
}

export class PiAuthStore implements CredentialStore {
  async read(providerId: string): Promise<Credential | undefined> {
    // 环境变量优先：如果用户显式 export 了 DEEPSEEK_API_KEY，
    // 不要被 auth.json 里可能过期的旧 key 覆盖。
    if (providerId === "deepseek" && process.env.DEEPSEEK_API_KEY) return undefined;
    return (await load())[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const all = await load();
    return Object.entries(all)
      .filter(([providerId]) => !(providerId === "deepseek" && process.env.DEEPSEEK_API_KEY))
      .map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const all = await load();
    const current = all[providerId];
    const next = await fn(current);
    if (next === undefined) return current;
    all[providerId] = next;
    await writeFile(AUTH_FILE, JSON.stringify(all, null, 2), { encoding: "utf8", mode: 0o600 });
    await chmod(AUTH_FILE, 0o600).catch(() => {});
    return next;
  }

  async delete(providerId: string): Promise<void> {
    const all = await load();
    if (!(providerId in all)) return;
    delete all[providerId];
    await writeFile(AUTH_FILE, JSON.stringify(all, null, 2), { encoding: "utf8", mode: 0o600 });
    await chmod(AUTH_FILE, 0o600).catch(() => {});
  }
}
