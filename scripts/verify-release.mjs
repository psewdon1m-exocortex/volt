import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const filename = process.argv[2];
if (!filename) throw new Error("release manifest path is required");
const manifest = JSON.parse(fs.readFileSync(filename, "utf8"));
if (manifest.schema_version !== 1 || manifest.service !== "volt" || manifest.component_role !== "secret-head") {
  throw new Error("release manifest identity is invalid");
}
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) throw new Error("release version is invalid");
if (!/^sha256:[a-f0-9]{64}$/.test(manifest.image?.digest || "") || !String(manifest.image?.reference || "").startsWith("ghcr.io/")) {
  throw new Error("release image is not immutable");
}
if (!/^https:\/\/github\.com\//.test(manifest.compose_bundle?.url || "")
  || !/^[a-f0-9]{64}$/.test(manifest.compose_bundle?.sha256 || "")) {
  throw new Error("compose bundle contract is invalid");
}
if (!/^\d+\.\d+\.\d+/.test(manifest.minimum_updater_version || "")
  || manifest.database_schema !== 2
  || manifest.backup_schema !== "exocortex-volt-logical-backup.v2"
  || !Number.isInteger(manifest.compose_contract) || manifest.compose_contract < 1) {
  throw new Error("release compatibility metadata is invalid");
}
const bundle = path.join(path.dirname(filename), `volt-${manifest.version}-compose.tar.gz`);
if (!fs.statSync(bundle).isFile()) throw new Error("compose bundle is missing");
const members = execFileSync("tar", ["-tzf", bundle], { encoding: "utf8" })
  .split(/\r?\n/)
  .map((entry) => entry.replace(/^\.\//, ""));
for (const required of [
  "compose.production.yaml",
  ".env.example",
  "install.sh",
  "nginx.security.conf",
  "updater/install.sh",
  "updater/updater-linux-amd64",
  "updater/systemd/updater.service",
  "helpers/servitor-backup/servitor-release-linux-amd64.json",
  "helpers/servitor-backup/servitor-release-linux-amd64.json.sig.json",
  `helpers/servitor-backup/servitor-${manifest.minimum_updater_version}-linux-amd64.tar.gz`,
]) {
  if (!members.includes(required)) throw new Error(`compose bundle is missing ${required}`);
}
if (members.some((member) => member.startsWith("helpers/neptune/"))) {
  throw new Error("compose bundle contains the legacy Linux worker");
}
console.log(`verified Volt ${manifest.version} release contract`);
