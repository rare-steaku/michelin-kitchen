import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  generateBranchProtectionGuide,
  generateLaunchdPlist,
  generateSystemdUnit,
  validateServiceConfig
} from "../src/main/autopilot-service.mjs";

const CLI_PATH = path.resolve("scripts/install-autopilot-service.mjs");

test("validateServiceConfig accepts valid inputs and applies defaults and port clamping", () => {
  const defaulted = validateServiceConfig({ repoPath: "/opt/kitchen" });
  assert.equal(defaulted.ok, true);
  assert.deepEqual(defaulted.config, {
    repoPath: "/opt/kitchen",
    nodePath: process.execPath,
    port: 4173,
    dataDir: "",
    label: "com.michelinkitchen.autopilot"
  });

  const lowPort = validateServiceConfig({ repoPath: "/opt/kitchen", port: 80 });
  assert.equal(lowPort.ok, true);
  assert.equal(lowPort.config.port, 1024);

  const highPort = validateServiceConfig({ repoPath: "/opt/kitchen", port: 99999 });
  assert.equal(highPort.ok, true);
  assert.equal(highPort.config.port, 65535);

  const nanPort = validateServiceConfig({ repoPath: "/opt/kitchen", port: "not-a-number" });
  assert.equal(nanPort.ok, true);
  assert.equal(nanPort.config.port, 4173);

  const custom = validateServiceConfig({
    repoPath: "/srv/my kitchen",
    nodePath: "/usr/local/bin/node",
    port: "4500.4",
    dataDir: "/var/data/kitchen",
    label: "org.example.kitchen-1_prod"
  });
  assert.equal(custom.ok, true);
  assert.equal(custom.config.port, 4500);
  assert.equal(custom.config.label, "org.example.kitchen-1_prod");
});

test("validateServiceConfig rejects empty repoPath, control chars/newlines, and invalid labels", () => {
  assert.equal(validateServiceConfig().ok, false);
  assert.equal(validateServiceConfig({ repoPath: "" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "   " }).ok, false);

  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen\nrm -rf /" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen\x00" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", nodePath: "/bin/node\r" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", dataDir: "/tmp/d\t1" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", label: "com.test\napp" }).ok, false);

  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", label: "" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", label: "ab" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", label: "a".repeat(81) }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", label: "bad label" }).ok, false);
  assert.equal(validateServiceConfig({ repoPath: "/opt/kitchen", label: "bad/label" }).ok, false);
});

test("generateLaunchdPlist emits valid XML with KeepAlive, RunAtLoad, optional KITCHEN_DATA_DIR, and strict escaping", () => {
  const withoutData = generateLaunchdPlist({
    repoPath: "/opt/kitchen",
    nodePath: "/usr/bin/node",
    port: 4173,
    label: "com.michelinkitchen.autopilot"
  });
  assert.match(withoutData, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(withoutData, /<!DOCTYPE plist PUBLIC/);
  assert.match(withoutData, /<plist version="1\.0">/);
  assert.match(withoutData, /<key>Label<\/key>\s*<string>com\.michelinkitchen\.autopilot<\/string>/);
  assert.match(withoutData, /<string>\/opt\/kitchen\/src\/main\/server\.mjs<\/string>/);
  assert.match(withoutData, /<key>WorkingDirectory<\/key>\s*<string>\/opt\/kitchen<\/string>/);
  assert.match(withoutData, /<key>PORT<\/key>\s*<string>4173<\/string>/);
  assert.equal(withoutData.includes("KITCHEN_DATA_DIR"), false);
  assert.match(withoutData, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(withoutData, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(withoutData, /<string>\/tmp\/com\.michelinkitchen\.autopilot\.out\.log<\/string>/);
  assert.match(withoutData, /<string>\/tmp\/com\.michelinkitchen\.autopilot\.err\.log<\/string>/);

  const escaped = generateLaunchdPlist({
    repoPath: `/opt/a&b<c>"d"'e'`,
    nodePath: `/bin/node<&>"'`,
    port: 5000,
    dataDir: `/data/x&y<z>"q"'w'`,
    label: "com.escape.test"
  });
  assert.ok(escaped.includes(`/opt/a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;`));
  assert.ok(escaped.includes(`/bin/node&lt;&amp;&gt;&quot;&apos;`));
  assert.ok(escaped.includes(`<key>KITCHEN_DATA_DIR</key>`));
  assert.ok(escaped.includes(`/data/x&amp;y&lt;z&gt;&quot;q&quot;&apos;w&apos;`));
  assert.equal(escaped.includes(`a&b<c>"d"'e'`), false);

  assert.throws(() => generateLaunchdPlist({ repoPath: "" }));
});

test("generateSystemdUnit emits user unit with Restart=always, PORT, optional KITCHEN_DATA_DIR, and quoted spaces", () => {
  const unit = generateSystemdUnit({
    repoPath: "/home/dev/michelin kitchen",
    nodePath: "/home/dev/my node/bin/node",
    port: 4200,
    dataDir: "/home/dev/kitchen data",
    label: "michelin-autopilot"
  });
  assert.match(unit, /\[Unit\]/);
  assert.match(unit, /\[Service\]/);
  assert.match(unit, /\[Install\]/);
  assert.match(unit, /Restart=always/);
  assert.match(unit, /RestartSec=5/);
  assert.match(unit, /WantedBy=default\.target/);
  assert.ok(unit.includes(`WorkingDirectory="/home/dev/michelin kitchen"`));
  assert.ok(unit.includes(`ExecStart="/home/dev/my node/bin/node" "/home/dev/michelin kitchen/src/main/server.mjs"`));
  assert.ok(unit.includes(`Environment=PORT=4200`));
  assert.ok(unit.includes(`Environment="KITCHEN_DATA_DIR=/home/dev/kitchen data"`));

  const plain = generateSystemdUnit({
    repoPath: "/opt/kitchen",
    nodePath: "/usr/bin/node",
    port: 4173
  });
  assert.ok(plain.includes("WorkingDirectory=/opt/kitchen"));
  assert.ok(plain.includes("ExecStart=/usr/bin/node /opt/kitchen/src/main/server.mjs"));
  assert.equal(plain.includes("KITCHEN_DATA_DIR"), false);

  assert.throws(() => generateSystemdUnit({ repoPath: "/opt/kitchen", label: "bad!" }));
});

test("generateBranchProtectionGuide produces sanitized gh api command and checklist", () => {
  const valid = generateBranchProtectionGuide({
    repoSlug: "acme/michelin-kitchen",
    baseBranch: "release/v1",
    requiredCheck: "verify"
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.repoSlug, "acme/michelin-kitchen");
  assert.equal(valid.branch, "release/v1");
  assert.equal(valid.requiredCheck, "verify");
  assert.match(valid.command, /^gh api -X PUT repos\/acme\/michelin-kitchen\/branches\/release\/v1\/protection /);
  assert.ok(valid.command.includes("required_status_checks[strict]=true"));
  assert.ok(valid.command.includes("required_status_checks[contexts][]=verify"));
  assert.ok(valid.command.includes("allow_force_pushes=false"));
  assert.ok(valid.command.includes("allow_deletions=false"));
  assert.ok(Array.isArray(valid.checklist) && valid.checklist.length >= 3);

  const sanitized = generateBranchProtectionGuide({
    repoSlug: "bad slug; rm -rf /",
    baseBranch: "../main;whoami",
    requiredCheck: "verify$(id)"
  });
  assert.equal(sanitized.repoSlug, "owner/repo");
  assert.equal(sanitized.branch, "main");
  assert.equal(sanitized.requiredCheck, "verify");
  assert.match(sanitized.command, /^gh api -X PUT repos\/owner\/repo\/branches\/main\/protection /);
  assert.equal(sanitized.command.includes("$(id)"), false);
  assert.equal(sanitized.command.includes("rm -rf"), false);
});

test("CLI supports --dry-run for darwin and linux and only writes when --write and --out are passed", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-autopilot-cli-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const darwinOut = path.join(tmpDir, "darwin.plist");
  const darwinDry = spawnSync(process.execPath, [
    CLI_PATH,
    "--platform", "darwin",
    "--repo", "/opt/kitchen",
    "--port", "4321",
    "--label", "com.test.autopilot",
    "--out", darwinOut,
    "--dry-run"
  ], { encoding: "utf8" });
  assert.equal(darwinDry.status, 0);
  assert.match(darwinDry.stdout, /<plist version="1\.0">/);
  assert.match(darwinDry.stdout, /<string>4321<\/string>/);
  assert.equal(fs.existsSync(darwinOut), false);

  const linuxDry = spawnSync(process.execPath, [
    CLI_PATH,
    "--platform", "linux",
    "--repo", "/opt/my kitchen",
    "--data-dir", "/var/my data",
    "--dry-run"
  ], { encoding: "utf8" });
  assert.equal(linuxDry.status, 0);
  assert.match(linuxDry.stdout, /\[Service\]/);
  assert.ok(linuxDry.stdout.includes(`WorkingDirectory="/opt/my kitchen"`));
  assert.ok(linuxDry.stdout.includes(`Environment="KITCHEN_DATA_DIR=/var/my data"`));

  const implicitDry = spawnSync(process.execPath, [
    CLI_PATH,
    "--platform", "linux",
    "--repo", "/opt/kitchen",
    "--out", path.join(tmpDir, "should-not-exist.service")
  ], { encoding: "utf8" });
  assert.equal(implicitDry.status, 0);
  assert.equal(fs.existsSync(path.join(tmpDir, "should-not-exist.service")), false);

  const writeMissingOut = spawnSync(process.execPath, [
    CLI_PATH,
    "--platform", "darwin",
    "--repo", "/opt/kitchen",
    "--write"
  ], { encoding: "utf8" });
  assert.notEqual(writeMissingOut.status, 0);
  assert.match(writeMissingOut.stderr, /--out/);

  const nestedOut = path.join(tmpDir, "nested", "com.test.autopilot.plist");
  const written = spawnSync(process.execPath, [
    CLI_PATH,
    "--platform", "darwin",
    "--repo", "/opt/kitchen",
    "--port", "4444",
    "--label", "com.test.autopilot",
    "--out", nestedOut,
    "--write"
  ], { encoding: "utf8" });
  assert.equal(written.status, 0);
  assert.equal(fs.existsSync(nestedOut), true);
  const fileText = fs.readFileSync(nestedOut, "utf8");
  assert.match(fileText, /<plist version="1\.0">/);
  assert.match(fileText, /<string>4444<\/string>/);

  const invalid = spawnSync(process.execPath, [
    CLI_PATH,
    "--platform", "darwin",
    "--repo", "/opt/kitchen",
    "--label", "bad/label",
    "--dry-run"
  ], { encoding: "utf8" });
  assert.notEqual(invalid.status, 0);
  assert.ok(invalid.stderr.length > 0);
});
