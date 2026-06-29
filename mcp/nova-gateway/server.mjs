#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { execSync } from "child_process";

const NOVA_BASE = "https://console.tapsvc.com/nova/api/v1/ai-gateway";

// 从 Chrome cookies 自动获取 token，失败时回退到环境变量
function getToken() {
  try {
    const script = `
from pycookiecheat import chrome_cookies
cookies = chrome_cookies('https://console.tapsvc.com')
token = cookies.get('token', '')
if token:
    print(token, end='')
`;
    const token = execSync(`python3 -c "${script}"`, {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    if (token) return token;
  } catch {}
  return process.env.NOVA_TOKEN || "";
}

let cachedToken = "";
let tokenFetchedAt = 0;

function freshToken() {
  const now = Date.now();
  // 每 10 分钟重新从 Chrome 读取一次
  if (!cachedToken || now - tokenFetchedAt > 10 * 60 * 1000) {
    cachedToken = getToken();
    tokenFetchedAt = now;
  }
  return cachedToken;
}

async function novaFetch(path) {
  const token = freshToken();
  if (!token) throw new Error("无法获取 Nova token：Chrome 中未找到，且未设置 NOVA_TOKEN 环境变量");

  const res = await fetch(`${NOVA_BASE}${path}`, {
    headers: {
      accept: "application/json",
      cookie: `token=${token}`,
    },
  });

  if (res.status === 401) {
    // token 可能过期，强制刷新重试一次
    cachedToken = "";
    const newToken = freshToken();
    const retry = await fetch(`${NOVA_BASE}${path}`, {
      headers: {
        accept: "application/json",
        cookie: `token=${newToken}`,
      },
    });
    if (!retry.ok) throw new Error(`Nova API 认证失败 (${retry.status})：token 可能已过期，请在浏览器中重新登录 console.tapsvc.com`);
    return retry.json();
  }

  if (!res.ok) throw new Error(`Nova API ${path}: ${res.status}`);
  return res.json();
}

const server = new Server(
  { name: "nova-gateway", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "nova_quota",
      description:
        "查询 Nova AI Gateway 当前配额使用情况：月度花费、预算上限、重置日期",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "nova_keys",
      description: "列出所有 API Key 及其各自的花费明细",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "nova_models",
      description: "列出网关可用的所有 AI 模型",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name } = request.params;

  try {
    if (name === "nova_quota") {
      const self = await novaFetch("/self");
      const remaining = self.maxBudget - self.spend;
      const pct = ((remaining / self.maxBudget) * 100).toFixed(1);
      const resetDate = new Date(self.budgetResetAt).toLocaleDateString("zh-CN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                user: self.userAlias,
                email: self.userEmail,
                department: self.primaryDepartmentPath,
                monthly_spend: `$${self.spend.toFixed(2)}`,
                monthly_budget: `$${self.maxBudget}`,
                remaining: `$${remaining.toFixed(2)} (${pct}%)`,
                budget_period: self.budgetDuration,
                reset_at: resetDate,
                key_count: self.keyCount,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === "nova_keys") {
      const keys = await novaFetch("/keys");
      const items = keys.items.map((k) => ({
        alias: k.keyAlias,
        key: k.keyName,
        spend: `$${k.spend.toFixed(2)}`,
        last_active: k.lastActive,
        blocked: k.blocked,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                keys: items,
                owned: keys.ownedKeys,
                max_allowed: keys.maxKeysPerUser,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === "nova_models") {
      const res = await fetch("https://llm-proxy.tapsvc.com/v1/models", {
        headers: {
          Authorization: `Bearer ${process.env.ANTHROPIC_API_KEY || ""}`,
        },
      });
      const data = await res.json();
      const models = data.data.map((m) => m.id);

      return {
        content: [{ type: "text", text: JSON.stringify({ models }, null, 2) }],
      };
    }

    return { content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
