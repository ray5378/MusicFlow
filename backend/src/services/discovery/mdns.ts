// Zeroconf/mDNS broadcast so the Home Assistant integration can auto-discover
// this MusicFlow instance (manifest.json declares _musicflow._tcp.local.).
//
// Mirrors MA's `_music_assistant._tcp.local.` broadcast. Uses `bonjour-service`
// (pure JS, no native deps — friendly to HA OS amd64/arm64 add-ons).
//
// A stable server UUID is stored in settings (server.uuid) so the same
// instance keeps the same UUID across restarts (HA's config flow uses it for
// unique_id deduplication).
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { Bonjour } from "bonjour-service";
import { createLogger } from "../../utils/logger.js";
import { getSetting, setSetting } from "../settings.js";

let bonjour: Bonjour | null = null;
let service: any = null;
const SERVICE_TYPE = "musicflow";
const PROTO = "tcp";

const log = createLogger("mDNS");

export function startMdnsBroadcast(port: number): void {
  if (bonjour) return;
  bonjour = new Bonjour();

  const hostname = (os.hostname() || "musicflow").toLowerCase().replace(/[^a-z0-9-]/g, "");
  const instanceName = `MusicFlow-${hostname}`;
  const uuid = getServerUuid();
  const version = readVersion();

  try {
    service = bonjour.publish({
      name: instanceName,
      type: SERVICE_TYPE,
      protocol: PROTO,
      port,
      txt: {
        version,
        uuid,
      },
    });
    log.info(`[mDNS] broadcasting ${instanceName}._${SERVICE_TYPE}._${PROTO}.local. on :${port} (uuid=${uuid})`);
  } catch (e: any) {
    log.error("publish failed", { err: e.message });
  }
}

export function stopMdnsBroadcast(): void {
  try { service?.stop(); } catch {}
  try { bonjour?.destroy(); } catch {}
  bonjour = null;
  service = null;
}

const SERVER_UUID_SETTING_KEY = "server.uuid";

function getServerUuid(): string {
  try {
    const stored = getSetting(SERVER_UUID_SETTING_KEY, "").trim();
    if (/^[0-9a-f-]{36}$/i.test(stored)) return stored;
    const generated = crypto.randomUUID();
    setSetting(SERVER_UUID_SETTING_KEY, generated);
    return generated;
  } catch {
    // Fallback to a transient UUID if persistence fails (worse for HA dedup,
    // but still functional).
    return crypto.randomUUID();
  }
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    return pkg.version || "1.0.0";
  } catch {
    return "1.0.0";
  }
}
