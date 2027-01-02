import fs from "node:fs";
import path from "node:path";
import {
  generateLaunchdPlist,
  generateSystemdUnit,
  validateServiceConfig
} from "../src/main/autopilot-service.mjs";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function parseArgs(argv) {
  const parsed = {
    platform: process.platform === "darwin" ? "darwin" : "linux",
    repoPath: process.cwd(),
    port: undefined,
    dataDir: "",
    label: undefined,
    outPath: "",
    write: false,
    dryRun: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--write") {
      parsed.write = true;
      continue;
    }
    if (token === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;

    const readValue = () => {
      if (inlineValue !== null) return inlineValue;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for flag ${flag}`);
      }
      i += 1;
      return next;
    };

    if (flag === "--platform") {
      parsed.platform = readValue();
    } else if (flag === "--repo") {
      parsed.repoPath = readValue();
    } else if (flag === "--port") {
      parsed.port = readValue();
    } else if (flag === "--data-dir") {
      parsed.dataDir = readValue();
    } else if (flag === "--label") {
      parsed.label = readValue();
    } else if (flag === "--out") {
      parsed.outPath = readValue();
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
  }

  return parsed;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  if (args.platform !== "darwin" && args.platform !== "linux") {
    console.error(`Error: --platform must be "darwin" or "linux" (received "${args.platform}")`);
    process.exit(1);
  }

  const rawCfg = {
    repoPath: args.repoPath,
    nodePath: process.execPath,
    dataDir: args.dataDir
  };
  if (args.port !== undefined) rawCfg.port = args.port;
  if (args.label !== undefined) rawCfg.label = args.label;

  const validated = validateServiceConfig(rawCfg);
  if (!validated.ok) {
    console.error(`Error: ${validated.error}`);
    process.exit(1);
  }

  const content = args.platform === "darwin"
    ? generateLaunchdPlist(validated.config)
    : generateSystemdUnit(validated.config);

  const shouldWrite = args.write && !args.dryRun;

  if (shouldWrite) {
    if (!args.outPath || !args.outPath.trim()) {
      console.error("Error: --write requires an explicit --out <path>");
      process.exit(1);
    }
    if (CONTROL_CHAR_RE.test(args.outPath)) {
      console.error("Error: --out path must not contain control characters or newlines");
      process.exit(1);
    }
    const targetPath = path.resolve(args.outPath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, "utf8");
    process.stdout.write(`Wrote ${args.platform} service definition to ${targetPath}\n`);
    return;
  }

  process.stdout.write(content);
}

main();
