import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { applyManifest } from "../apply";
import { getAgentAdapters } from "../adapters";
import { pathExists, sha256 } from "../fs-utils";
import { scanManifest } from "../manifest";
import { MANIFEST_SCHEMA_VERSION, type CcSyncManifest } from "../types";
import {
  createTempHome,
  must,
  readFixture,
  removeTempHome,
  seedAgentFixtures,
  withHome,
  writeFixture,
} from "./test-utils";

const tempHomes: string[] = [];

afterEach(async () => {
  await Promise.all(tempHomes.splice(0).map(removeTempHome));
});

describe("manifest apply", () => {
  test("replaces a Codex server without leaving old keys or changing adjacent tables", async () => {
    const home = await createTempHome("codex-update");
    tempHomes.push(home);
    const config = join(home, ".codex", "config.toml");
    await writeFixture(
      config,
      '[project]\nname = "demo"\n[mcp_servers.sample]\ncommand = "alpha"\nargs = ["old"]\n  [other]\nvalue = 1\n',
    );
    await withHome(home, async () => {
      const manifest = await scanManifest({ deviceId: "local", machineName: "local" });
      const server = must(manifest.mcpServers.find((item) => item.name === "sample"), "sample");
      await applyManifest({
        ...manifest,
        mcpServers: [{ ...server, command: "beta", args: [] }],
      });
    });
    expect(Bun.TOML.parse(await readFixture(config))).toEqual({
      project: { name: "demo" },
      mcp_servers: { sample: { command: "beta" } },
      other: { value: 1 },
    });
  });

  test("repairs duplicate generated keys only inside the server being replaced", async () => {
    const home = await createTempHome("codex-repair");
    tempHomes.push(home);
    const config = join(home, ".codex", "config.toml");
    const original = '[mcp_servers.sample]\ncommand = "alpha"\n';
    const broken = original + 'command = "beta"\n[other]\nvalue = 1\n';
    await writeFixture(config, original);
    await withHome(home, async () => {
      const manifest = await scanManifest({ deviceId: "local", machineName: "local" });
      await writeFixture(config, broken);
      await applyManifest(manifest);
      expect(Bun.TOML.parse(await readFixture(config))).toEqual({
        mcp_servers: { sample: { command: "alpha" } },
        other: { value: 1 },
      });
      const unrelated = broken + "value = 2\n";
      await writeFixture(config, unrelated);
      await expect(applyManifest(manifest)).rejects.toThrow();
      expect(await readFixture(config)).toBe(unrelated);
    });
  });

  test("applies custom skills and MCP configs into a second fake home", async () => {
    const sourceHome = await createTempHome("apply-source");
    const targetHome = await createTempHome("apply-target");
    tempHomes.push(sourceHome, targetHome);
    await seedAgentFixtures(sourceHome);

    const sourceManifest = await withHome(sourceHome, async () =>
      scanManifest({
        deviceId: "device-a",
        machineName: "Fake Device A",
        adapters: getAgentAdapters(),
      }),
    );

    const applyResult = await withHome(targetHome, async () =>
      applyManifest(sourceManifest, { adapters: getAgentAdapters() }),
    );

    expect(applyResult.changes.some((change) => change.action === "created")).toBe(true);
    expect(
      await readFixture(
        join(targetHome, ".codex", "skills", "custom-skills", "team-skill", "SKILL.md"),
      ),
    ).toContain("Keep the shared workflow in sync.");

    const cursorConfig = JSON.parse(await readFixture(join(targetHome, ".cursor", "mcp.json"))) as {
      mcpServers?: Record<string, { env?: Record<string, string> }>;
    };
    const cursorTool = must(cursorConfig.mcpServers?.["cursor-tool"], "cursor MCP server");
    expect(cursorTool.env?.PUBLIC_FLAG).toBe("yes");
    expect(cursorTool.env?.API_TOKEN).toBeUndefined();

    const codexConfig = await readFixture(join(targetHome, ".codex", "config.toml"));
    expect(codexConfig).toContain("[mcp_servers.codexTool]");
    expect(codexConfig).toContain('args = ["codex-mcp"]');

    const claudeConfig = JSON.parse(await readFixture(join(targetHome, ".claude.json"))) as {
      mcpServers: Record<string, { command: string }>;
    };
    expect(must(claudeConfig.mcpServers["claude-memory"], "Claude MCP server").command).toBe("uvx");

    const targetManifest = await withHome(targetHome, async () =>
      scanManifest({
        deviceId: "device-b",
        machineName: "Fake Device B",
        adapters: getAgentAdapters(),
      }),
    );
    expect(targetManifest.hash).toBe(sourceManifest.hash);
  });

  test("skips custom skill files that try to escape their skill root", async () => {
    const targetHome = await createTempHome("path-safety");
    tempHomes.push(targetHome);
    const unsafeManifest: CcSyncManifest = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      createdAt: Date.now(),
      deviceId: "device-a",
      machineName: "Fake Device A",
      platform: process.platform,
      agents: [],
      registrySkills: [],
      customSkills: [
        {
          agent: "codex",
          root: "~/.codex/skills/safety",
          name: "safety",
          files: [
            {
              path: "../escape.txt",
              content: "do not write me",
              sha256: sha256("do not write me"),
              size: "do not write me".length,
              updatedAt: Date.now(),
            },
          ],
          hash: "unsafe",
        },
      ],
      mcpServers: [],
      hash: "unsafe",
    };

    const applyResult = await withHome(targetHome, async () =>
      applyManifest(unsafeManifest, { adapters: getAgentAdapters() }),
    );

    expect(applyResult.changes).toContainEqual({
      path: "../escape.txt",
      action: "skipped",
      message: "path escapes skill root",
    });
    expect(await pathExists(join(targetHome, ".codex", "skills", "escape.txt"))).toBe(false);
  });

  test("skips MCP config paths outside known agent config files", async () => {
    const targetHome = await createTempHome("mcp-safety");
    tempHomes.push(targetHome);
    const unsafeManifest: CcSyncManifest = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      createdAt: Date.now(),
      deviceId: "device-a",
      machineName: "Fake Device A",
      platform: process.platform,
      agents: [],
      registrySkills: [],
      customSkills: [],
      mcpServers: [
        {
          agent: "codex",
          configPath: "~/.zshrc.toml",
          name: "unsafe",
          enabled: true,
          transport: "stdio",
          command: "node",
          args: ["unsafe.js"],
        },
      ],
      hash: "unsafe",
    };

    const applyResult = await withHome(targetHome, async () =>
      applyManifest(unsafeManifest, { adapters: getAgentAdapters() }),
    );

    expect(applyResult.changes).toContainEqual({
      path: "~/.zshrc.toml",
      action: "skipped",
      message: "MCP config path is not a known user-level config for this agent",
    });
    expect(await pathExists(join(targetHome, ".zshrc.toml"))).toBe(false);
  });
});

describe("Codex MCP updates", () => {
  for (const key of ["sample", '"sample"', "'sample'", '"sample.dev"']) {
    test('keeps local authentication when updating ' + key, async () => {
      const home = await createTempHome("codex-auth");
      tempHomes.push(home);
      const config = join(home, ".codex", "config.toml");
      const url = "https://example.invalid/mcp";
      await writeFixture(config, "[mcp_servers." + key + "]\n" +
        'url = "' + url + '"\nbearer_token_env_var = "LOCAL_AUTH"\n[other]\nvalue = 1\n');
      await withHome(home, async () => {
        const manifest = await scanManifest({ deviceId: "local", machineName: "local" });
        const server = must(manifest.mcpServers[0], "server");
        await applyManifest({
          ...manifest,
          mcpServers: [{ ...server, enabled: false }, { ...server, name: "later" }],
        });
        expect(Bun.TOML.parse(await readFixture(config))).toEqual({
          mcp_servers: {
            [server.name]: { url, disabled: true, bearer_token_env_var: "LOCAL_AUTH" },
            later: { url },
          },
          other: { value: 1 },
        });
      });
    });
  }

  for (const section of ["http_headers", "env_http_headers"]) {
    test("leaves local " + section + " settings untouched", async () => {
      const home = await createTempHome("codex-headers");
      tempHomes.push(home);
      const config = join(home, ".codex", "config.toml");
      const original = `[mcp_servers.sample]
url = "https://example.invalid"
[mcp_servers.sample.${section}]
X-Theme = "LOCAL_THEME"
`;
      await writeFixture(config, original);
      await withHome(home, async () => {
        const manifest = await scanManifest({ deviceId: "local", machineName: "local" });
        const server = must(manifest.mcpServers.find((item) => item.name === "sample"), "sample");
        const result = await applyManifest({
          ...manifest,
          mcpServers: [{ ...server, url: "https://different.invalid" }],
        });
        expect(result.changes[0]?.action).toBe("skipped");
        expect(await readFixture(config)).toBe(original);
      });
    });
  }

  test("does not move local authentication to another endpoint or accept invalid names", async () => {
    const home = await createTempHome("codex-guard");
    tempHomes.push(home);
    const config = join(home, ".codex", "config.toml");
    const original = '[mcp_servers.sample]\nurl = "https://example.invalid"\nbearer_token_env_var = "LOCAL_AUTH"\n';
    await writeFixture(config, original);
    await withHome(home, async () => {
      const manifest = await scanManifest({ deviceId: "local", machineName: "local" });
      const server = must(manifest.mcpServers[0], "server");
      const result = await applyManifest({
        ...manifest,
        mcpServers: [
          { ...server, url: "https://different.invalid" },
          { ...server, name: "invalid]\n[other" },
        ],
      });
      expect(result.changes.map((change) => change.action)).toEqual(["skipped", "skipped"]);
      expect(await readFixture(config)).toBe(original);
    });
  });
});
