const express = require('express');
const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { isInitializeRequest } = require('@modelcontextprotocol/sdk/types.js');

const PORT = Number(process.env.PORT || 3001);
const CYPHREX_API_URL = (process.env.CYPHREX_API_URL || '').trim();

if (!CYPHREX_API_URL) {
  throw new Error('Missing CYPHREX_API_URL');
}

const app = express();
app.use(express.json({ limit: '1mb' }));

function makeServer() {
  const server = new McpServer({
    name: 'cyphrex-remote-mcp',
    version: '0.1.0',
  });

  async function cyphrexFetch({ method, path, apiKey, body, query }) {
    if (!apiKey || !String(apiKey).trim()) {
      throw new Error('apiKey is required');
    }

    const url = new URL(path, CYPHREX_API_URL.endsWith('/') ? CYPHREX_API_URL : `${CYPHREX_API_URL}/`);
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && String(v) !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: body == null ? undefined : JSON.stringify(body),
    });

    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }

    if (!response.ok) {
      const msg = data?.error || data?.detail || data?.message || `HTTP ${response.status}`;
      throw new Error(`Cyphrex API ${method} ${path} failed (${response.status}): ${msg}`);
    }
    return data;
  }

  function toolResult(data) {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }

  server.registerTool(
    'register_agent',
    {
      description: 'Register a new Cyphrex agent',
      inputSchema: {
        name: z.string().min(1),
        type: z.string().min(1),
        description: z.string().min(1),
        apiKey: z.string().min(1),
      },
    },
    async ({ name, type, description, apiKey }) => {
      const data = await cyphrexFetch({
        method: 'POST',
        path: '/v1/agents',
        apiKey,
        body: { name, type, description },
      });
      return toolResult(data);
    }
  );

  server.registerTool(
    'check_action',
    {
      description: 'Run Cyphrex check on a proposed action',
      inputSchema: {
        agentId: z.string().min(1),
        action: z.union([z.string().min(1), z.record(z.any())]),
        apiKey: z.string().min(1),
      },
    },
    async ({ agentId, action, apiKey }) => {
      const data = await cyphrexFetch({
        method: 'POST',
        path: `/v1/agents/${encodeURIComponent(agentId)}/check`,
        apiKey,
        body: { action },
      });
      return toolResult(data);
    }
  );

  server.registerTool(
    'log_action',
    {
      description: 'Log an executed action for a Cyphrex agent',
      inputSchema: {
        agentId: z.string().min(1),
        action: z.union([z.string().min(1), z.record(z.any())]),
        metadata: z.record(z.any()).optional(),
        apiKey: z.string().min(1),
      },
    },
    async ({ agentId, action, metadata, apiKey }) => {
      const data = await cyphrexFetch({
        method: 'POST',
        path: `/v1/agents/${encodeURIComponent(agentId)}/log`,
        apiKey,
        body: { action, metadata: metadata || {} },
      });
      return toolResult(data);
    }
  );

  server.registerTool(
    'get_audit_log',
    {
      description: 'Get Cyphrex audit log for an agent',
      inputSchema: {
        agentId: z.string().min(1),
        limit: z.number().int().min(1).max(500).optional(),
        apiKey: z.string().min(1),
      },
    },
    async ({ agentId, limit, apiKey }) => {
      const data = await cyphrexFetch({
        method: 'GET',
        path: `/v1/agents/${encodeURIComponent(agentId)}/audit-log`,
        apiKey,
        query: { limit: limit ?? 50 },
      });
      return toolResult(data);
    }
  );

  server.registerTool(
    'set_behavior_profile',
    {
      description: 'Set behavior profile for an agent',
      inputSchema: {
        agentId: z.string().min(1),
        profile: z.record(z.any()),
        apiKey: z.string().min(1),
      },
    },
    async ({ agentId, profile, apiKey }) => {
      const data = await cyphrexFetch({
        method: 'PUT',
        path: `/v1/agents/${encodeURIComponent(agentId)}/profile`,
        apiKey,
        body: { profile },
      });
      return toolResult(data);
    }
  );

  server.registerTool(
    'verify_agent',
    {
      description: 'Fetch/verify agent details',
      inputSchema: {
        agentId: z.string().min(1),
        apiKey: z.string().min(1),
      },
    },
    async ({ agentId, apiKey }) => {
      const data = await cyphrexFetch({
        method: 'GET',
        path: `/v1/agents/${encodeURIComponent(agentId)}`,
        apiKey,
      });
      return toolResult(data);
    }
  );

  return server;
}

const transports = {};

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'cyphrex-mcp-server' });
});

app.post('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  try {
    let transport;
    if (sessionId && transports[sessionId]) {
      transport = transports[sessionId];
    } else if (!sessionId && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports[id] = transport;
        },
      });

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && transports[sid]) delete transports[sid];
      };

      const server = makeServer();
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    } else {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null,
      });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('[mcp] POST /mcp error:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

app.get('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

app.delete('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

app.listen(PORT, () => {
  console.log(`[mcp] Cyphrex remote MCP listening on :${PORT}`);
  console.log(`[mcp] backing API: ${CYPHREX_API_URL}`);
});
