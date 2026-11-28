export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return jsonResponse(200, {
        ok: true,
        name: 'invoice-extract-mcp',
        transport: 'streamable-http',
        endpoint: '/mcp'
      });
    }

    if (url.pathname !== '/mcp') {
      return jsonResponse(404, {
        jsonrpc: '2.0',
        error: { code: -32601, message: 'Not found' },
        id: null
      });
    }

    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: {
          'allow': 'POST',
          'content-type': 'text/plain; charset=utf-8'
        }
      });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonRpcError(null, -32700, 'Parse error: invalid JSON');
    }

    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return jsonRpcError(body && 'id' in body ? body.id : null, -32600, 'Invalid Request');
    }

    const id = 'id' in body ? body.id : null;

    try {
      switch (body.method) {
        case 'initialize':
          return jsonRpcResult(id, {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {}
            },
            serverInfo: {
              name: 'invoice-extract-mcp',
              version: '1.0.0'
            },
            instructions:
              'Use the extract_invoice tool to send a base64-encoded invoice or receipt file and receive structured extraction results.'
          });

        case 'notifications/initialized':
          return new Response(null, { status: 204 });

        case 'ping':
          return jsonRpcResult(id, {});

        case 'tools/list':
          return jsonRpcResult(id, {
            tools: [
              {
                name: 'extract_invoice',
                description:
                  'Extract structured data from an invoice or receipt file. Accepts PDF, PNG, JPEG, WEBP, or plain text as base64.',
                inputSchema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['file_base64', 'mime'],
                  properties: {
                    file_base64: {
                      type: 'string',
                      description: 'Base64-encoded file content, max 8 MB before base64 encoding.'
                    },
                    mime: {
                      type: 'string',
                      enum: [
                        'application/pdf',
                        'image/png',
                        'image/jpeg',
                        'image/webp',
                        'text/plain'
                      ],
                      description: 'MIME type of the provided file.'
                    }
                  }
                }
              }
            ]
          });

        case 'tools/call':
          return await handleToolCall(body, request, env);

        default:
          return jsonRpcError(id, -32601, `Method not found: ${body.method}`);
      }
    } catch (err) {
      return jsonRpcError(id, -32603, err instanceof Error ? err.message : 'Internal error');
    }
  }
};

async function handleToolCall(body, request, env) {
  const id = 'id' in body ? body.id : null;
  const params = body.params || {};

  if (params.name !== 'extract_invoice') {
    return jsonRpcError(id, -32601, `Unknown tool: ${params.name || ''}`.trim());
  }

  const args = params.arguments || {};
  const fileBase64 = args.file_base64;
  const mime = args.mime;
  const allowedMimes = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/webp',
    'text/plain'
  ]);

  if (typeof fileBase64 !== 'string' || !fileBase64.trim()) {
    return jsonRpcResult(id, toolError('Invalid input: file_base64 must be a non-empty string.'));
  }

  if (typeof mime !== 'string' || !allowedMimes.has(mime)) {
    return jsonRpcResult(
      id,
      toolError(
        'Invalid input: mime must be one of application/pdf, image/png, image/jpeg, image/webp, text/plain.'
      )
    );
  }

  const apiKey = getForwardedApiKey(request);
  if (!apiKey) {
    return jsonRpcResult(
      id,
      toolError('Missing API key. Send Authorization: Bearer <key> or x-api-key in the MCP request.')
    );
  }

  const apiHost = env.API_HOST || 'https://API_HOST';
  const upstreamUrl = `${apiHost.replace(/\/$/, '')}/v1/extract`;

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey
      },
      body: JSON.stringify({
        file: fileBase64,
        mime
      })
    });
  } catch {
    return jsonRpcResult(
      id,
      toolError('Upstream request failed. Please retry in a moment.')
    );
  }

  if (upstream.ok) {
    const text = await upstream.text();
    return jsonRpcResult(id, {
      content: [
        {
          type: 'text',
          text
        }
      ]
    });
  }

  const upstreamText = await safeText(upstream);
  const message = mapApiError(upstream.status, upstreamText);
  return jsonRpcResult(id, toolError(message));
}

function getForwardedApiKey(request) {
  const xApiKey = request.headers.get('x-api-key');
  if (xApiKey && xApiKey.trim()) return xApiKey.trim();

  const auth = request.headers.get('authorization');
  if (!auth) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function mapApiError(status, bodyText) {
  const detail = bodyText ? ` Upstream response: ${truncate(bodyText, 500)}` : '';
  switch (status) {
    case 401:
      return 'Authentication failed: missing or invalid API key for the Invoice & Receipt Extract API.' + detail;
    case 413:
      return 'The file is too large. The API accepts files up to 8 MB.' + detail;
    case 415:
      return 'Unsupported file type. Use one of: application/pdf, image/png, image/jpeg, image/webp, text/plain.' + detail;
    case 422:
      return 'The file could not be processed. For scanned PDFs without a text layer, send the page as an image instead.' + detail;
    case 502:
      return 'Extraction failed upstream. Please retry the request.' + detail;
    default:
      return `Unexpected upstream error (${status}).` + detail;
  }
}

function toolError(message) {
  return {
    content: [
      {
        type: 'text',
        text: message
      }
    ],
    isError: true
  };
}

async function safeText(response) {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function truncate(value, max) {
  return value.length > max ? value.slice(0, max) + '…' : value;
}

function jsonRpcResult(id, result) {
  return jsonResponse(200, {
    jsonrpc: '2.0',
    id,
    result
  });
}

function jsonRpcError(id, code, message) {
  return jsonResponse(200, {
    jsonrpc: '2.0',
    id,
    error: { code, message }
  });
}

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  });
}
