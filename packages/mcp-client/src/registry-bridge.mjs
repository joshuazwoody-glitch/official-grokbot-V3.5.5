import { createHash } from 'node:crypto';

const SUPPORTED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const SENSITIVE_LEVELS = new Set(['sensitive-operation', 'administrative-operation', 'external-communication']);

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toRegistrySchema(source, path = '$') {
  if (!plain(source)) throw new TypeError(path + ' must be an object schema');
  if (source.$ref || source.anyOf || source.oneOf || source.allOf || source.not || source.if) {
    throw new TypeError(path + ' uses a JSON Schema composition keyword not supported by the initial registry');
  }
  const type = source.type;
  if (!SUPPORTED_TYPES.has(type)) throw new TypeError(path + ' has an unsupported or missing type');

  const result = { type };
  if (Array.isArray(source.enum)) {
    if (source.enum.some((value) => value !== null && !['string','number','boolean'].includes(typeof value))) {
      throw new TypeError(path + '.enum contains unsupported values');
    }
    result.enum = source.enum;
  }
  for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) {
    if (Number.isFinite(source[key])) result[key] = source[key];
  }
  if (type === 'object') {
    const properties = {};
    for (const [name, schema] of Object.entries(source.properties ?? {})) {
      properties[name] = toRegistrySchema(schema, path + '.properties.' + name);
    }
    result.properties = properties;
    result.required = Array.isArray(source.required) ? source.required.filter((name) => Object.hasOwn(properties, name)) : [];
    result.additionalProperties = source.additionalProperties === true;
  }
  if (type === 'array') {
    result.items = toRegistrySchema(source.items ?? { type: 'string' }, path + '.items');
  }
  return result;
}

function stableToolId(serverId, toolName) {
  const slug = String(toolName).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'tool';
  const suffix = digest({ serverId, toolName }).slice(0, 10);
  return 'mcp.' + serverId + '.' + slug + '.' + suffix;
}

function schemaVersion(tool) {
  const hash = digest({
    input: tool.inputSchema,
    output: tool.outputSchema ?? null,
    annotations: tool.annotations ?? {}
  });
  const patch = Number.parseInt(hash.slice(0, 8), 16) % 1_000_000_000;
  return '1.0.' + patch;
}

function validateRegistry(registry) {
  for (const method of ['register', 'assignAgentTool', 'discover', 'invoke', 'verifyAuthorizationContext']) {
    if (typeof registry?.[method] !== 'function') throw new TypeError('Registry is missing method: ' + method);
  }
}

export function createRegistryMcpAuthorizer(registry) {
  validateRegistry(registry);
  return async (request) => {
    const context = request?.authorizationContext;
    return registry.verifyAuthorizationContext(context, {
      agentId: request.agentId,
      inputDigest: request.inputDigest
    });
  };
}

export function createMcpRegistryBridge({ registry, supervisor }) {
  validateRegistry(registry);
  if (!supervisor || typeof supervisor.connect !== 'function' ||
      typeof supervisor.discover !== 'function' || typeof supervisor.invokeTool !== 'function') {
    throw new TypeError('A configured MCP supervisor is required');
  }

  const installed = new Map();

  async function connectAndSync(serverId, agentId) {
    await supervisor.connect(serverId, agentId);
    const discovery = supervisor.discover(serverId, agentId);
    const activeIds = new Set();
    const registered = [];
    const unsupported = [];

    for (const tool of discovery.tools) {
      const id = stableToolId(serverId, tool.name);
      const version = schemaVersion(tool);
      let inputSchema;
      try {
        inputSchema = toRegistrySchema(tool.inputSchema, '$.inputSchema');
      } catch (error) {
        unsupported.push({ name: tool.name, reason: String(error?.message ?? error).slice(0, 500) });
        continue;
      }

      const policy = tool.policy ?? {
        level: 'sensitive-operation',
        scopes: [],
        requiresApproval: true
      };
      const level = policy.level ?? 'sensitive-operation';
      const descriptor = {
        id,
        name: 'MCP ' + serverId + ': ' + tool.name,
        description: String(tool.description || 'MCP tool').trim().slice(0, 4000) || 'MCP tool',
        version,
        category: 'integration',
        inputSchema,
        outputSchema: { type: 'object' },
        permissions: { level, scopes: policy.scopes ?? [] },
        supportedAgents: [agentId],
        execution: {
          environment: 'mcp',
          timeoutMs: 30_000,
          maxInputBytes: 64 * 1024,
          maxOutputBytes: 256 * 1024,
          maxConcurrent: 1,
          retryPolicy: 'never',
          maxRetries: 0
        },
        security: {
          classification: SENSITIVE_LEVELS.has(level) ? 'sensitive' : 'internal',
          requiresApproval: policy.requiresApproval !== false,
          redactFields: ['password', 'token', 'secret', 'authorization', 'api_key']
        },
        documentation: 'Discovered from MCP server ' + serverId + '; server-provided metadata is untrusted.'
      };

      const key = id + '@' + version;
      if (!installed.has(key)) {
        try {
          registry.register({
            descriptor,
            execute: async (args, context) => {
              const response = await supervisor.invokeTool(
                serverId,
                agentId,
                tool.name,
                args,
                context.authorizationContext
              );
              if (!response.ok) {
                return {
                  isError: true,
                  content: response.result?.content ?? [{ type: 'text', text: 'MCP tool reported an error' }],
                  structuredContent: response.result?.structuredContent ?? null
                };
              }
              return response.result;
            }
          });
          installed.set(key, { id, version, agentId, serverId, toolName: tool.name });
        } catch (error) {
          if (!String(error?.message ?? error).includes('already registered')) throw error;
          installed.set(key, { id, version, agentId, serverId, toolName: tool.name });
        }
      }

      registry.assignAgentTool(agentId, id, {
        scopes: descriptor.permissions.scopes,
        maxPermissionLevel: level
      });
      activeIds.add(key);
      registered.push({ id, version, name: tool.name, permissionLevel: level });
    }

    for (const [key, entry] of installed) {
      if (entry.serverId === serverId && entry.agentId === agentId && !activeIds.has(key)) {
        // Old schema versions remain registered for history, but are not discoverable by the agent.
        // The agent's explicit assignment is still required for any future invocation.
      }
    }
    return {
      serverId,
      agentId,
      registered,
      unsupported,
      resources: discovery.resources.map((item) => item.uri),
      prompts: discovery.prompts.map((item) => item.name),
      resourceTemplates: discovery.resourceTemplates.map((item) => item.uriTemplate)
    };
  }

  return { connectAndSync };
}
