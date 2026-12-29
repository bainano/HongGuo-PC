// 官方设备身份：注册一次、持久化复用。
// 上游对互动写操作（收藏/点赞/评论）按「服务端注册过的 device_id + install_id」放行；
// 内置的公共设备号已被风控标记（写操作返回 101144/101042），因此这里走官方匿名设备注册。
// 协议移植自 N3urda/hongguoTV、charlie901208/HGTV（GPL-3.0-only）的 device_register 实现。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const REGISTER_URL =
  "https://log5-applog-lf.fqnovel.com/service/2/device_register/?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1";
const KDF_SALT = Buffer.from(
  "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58",
  "hex"
);
const REGISTER_UA =
  "com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";
const MAGIC = Buffer.from("746305100000", "hex");

let cache = null;
let pending = null;

export function deviceFile(dataDir) {
  return path.join(dataDir, "device.json");
}

function readSaved(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(deviceFile(dataDir), "utf8"));
    if (raw && /^\d{6,30}$/.test(String(raw.deviceId || raw.device_id || "")) && /^\d{6,30}$/.test(String(raw.iid || raw.install_id || ""))) {
      return {
        deviceId: String(raw.deviceId || raw.device_id),
        iid: String(raw.iid || raw.install_id),
        cdid: String(raw.cdid || crypto.randomUUID()),
        createdAt: Number(raw.createdAt) || Date.now(),
      };
    }
  } catch (_) {
    /* 首次运行没有文件 */
  }
  return null;
}

function writeSaved(dataDir, identity) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(deviceFile(dataDir), JSON.stringify(identity, null, 2));
  } catch (error) {
    console.warn("[device] 保存设备身份失败:", error.message);
  }
}

function ttEncrypt(compressed) {
  const random = crypto.randomBytes(32);
  const derived = crypto
    .createHash("sha512")
    .update(Buffer.concat([crypto.createHash("sha512").update(random).digest(), KDF_SALT]))
    .digest();
  const cipher = crypto.createCipheriv("aes-128-cbc", derived.subarray(0, 16), derived.subarray(16, 32));
  const plaintext = Buffer.concat([crypto.createHash("sha512").update(compressed).digest(), compressed]);
  return Buffer.concat([MAGIC, random, cipher.update(plaintext), cipher.final()]);
}

function buildRegisterBody() {
  const now = Date.now();
  const cdid = crypto.randomUUID();
  const header = {
    display_name: "红果免费短剧", update_version_code: 74332, manifest_version_code: 74332,
    app_version_minor: "7.4.3.32", aid: 8662, channel: "update_64", package: "com.phoenix.read",
    app_version: "7.4.3.32", version_code: 74332, sdk_version: "3.7.0-rc.34-fanqie-xiaoshuo",
    sdk_target_version: 29, git_hash: "3a88f4e", os: "Android", os_version: "16", os_api: 36,
    device_model: "25053RT47C", device_brand: "Redmi", device_manufacturer: "Redmi",
    cpu_abi: "arm64-v8a", release_build: "b5e187f", density_dpi: 520, display_density: "mdpi",
    resolution: "1280x2772", language: "zh", timezone: 8, access: "wifi", not_request_sender: 0,
    carrier: "CHINA MOBILE", mcc_mnc: "46000", rom: "eng.root.20231116.160340",
    rom_version: "W528JS release-keys", cdid,
    sig_hash: "56a962410c494bbaf0b58dba20cae56f", openudid: crypto.randomBytes(8).toString("hex"),
    clientudid: crypto.randomUUID(), ipv6_list: [], region: "CN", tz_name: "Asia/Shanghai",
    tz_offset: 28800, sim_region: "cn", sim_serial_number: [], oaid_may_support: false,
    req_id: crypto.randomUUID(), device_platform: "android",
    custom: { account_region_src: "fallback", account_region: "cn", host_bit: 64, dragon_device_type: "phone" },
    pre_installed_channel: "", apk_first_install_time: now, is_system_app: 0, sdk_flavor: "china", guest_mode: 0,
  };
  const compressed = gzipSync(Buffer.from(JSON.stringify({ magic_tag: "ss_app_log", header, _gen_time: now })));
  const data = ttEncrypt(compressed);
  const headers = {
    "User-Agent": REGISTER_UA,
    Accept: "application/json",
    "Content-Type": "application/octet-stream;tt-data=a",
    "log-encode-type": "gzip",
    "x-ss-dp": "8662",
    "x-ss-req-ticket": String(now),
    "x-vc-bdturing-sdk-version": "4.0.3.cn",
    lc: "101",
    "sdk-version": "2",
    "passport-sdk-version": "5051452",
    "x-neptune": "-8|50:51:59:30:40:47:49:39",
    "x-ss-stub": crypto.createHash("md5").update(data).digest("hex").toUpperCase(),
  };
  return { headers, body: data, cdid };
}

export async function registerDevice() {
  const { headers, body, cdid } = buildRegisterBody();
  const res = await fetch(REGISTER_URL, { method: "POST", headers, body, signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`设备注册失败 HTTP ${res.status}`);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw new Error("设备注册返回无法解析");
  }
  const data = json?.data || json;
  const deviceId = String(data?.device_id_str || data?.device_id || "");
  const iid = String(data?.install_id_str || data?.install_id || "");
  if (!/^\d{6,30}$/.test(deviceId) || !/^\d{6,30}$/.test(iid)) throw new Error("设备注册未返回有效身份");
  return { deviceId, iid, cdid, createdAt: Date.now() };
}

// 取设备身份：内存 → 磁盘 → 在线注册（并发只注册一次）
export async function getDeviceIdentity({ dataDir, fresh = false } = {}) {
  if (!fresh && cache) return cache;
  if (!fresh) {
    const saved = dataDir ? readSaved(dataDir) : null;
    if (saved) return (cache = saved);
  }
  if (!pending) {
    pending = registerDevice()
      .then((identity) => {
        cache = identity;
        if (dataDir) writeSaved(dataDir, identity);
        return identity;
      })
      .finally(() => {
        pending = null;
      });
  }
  return pending;
}

export function resetDeviceCache() {
  cache = null;
}
