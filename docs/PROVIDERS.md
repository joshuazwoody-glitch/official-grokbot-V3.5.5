# Provider configuration

GrokBot's model-provider layer is optional. No cloud API key is required to run the desktop, runtime host or local agent infrastructure. Local Ollama is supported without a key.

## Provider IDs and credentials

| Provider ID | Environment key |
|---|---|
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `google` / `gemini` alias | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| `xai` | `XAI_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `groq` | `GROQ_API_KEY` |
| `cerebras` | `CEREBRAS_API_KEY` |
| `nvidia` | `NVIDIA_API_KEY` or `NVIDIA_NIM_API_KEY` |
| `mistral` | `MISTRAL_API_KEY` |
| `ollama` | No key; default base URL is `http://127.0.0.1:11434/v1` |

Keys are read from process environment variables. `apiKey` is deliberately rejected inside `GROKBOT_PROVIDER_CONFIG`; do not store keys in model or agent settings. Use a local `.env` file excluded by Git, or inject environment variables through your deployment.

## Configuration

Set `GROKBOT_PROVIDER_CONFIG` to JSON keyed by provider ID. A model must declare its exact installed/vendor model ID, context window and capability flags:

```json
{
  "ollama": {
    "models": [
      {
        "id": "qwen3:8b",
        "contextWindow": 32768,
        "maxOutputTokens": 4096,
        "capabilities": {
          "tools": true,
          "vision": false,
          "streaming": false
        }
      }
    ]
  },
  "openai": {
    "models": [
      {
        "id": "REPLACE_WITH_A_MODEL_ID",
        "contextWindow": 128000,
        "maxOutputTokens": 4096,
        "capabilities": {
          "tools": true,
          "vision": true,
          "streaming": true
        },
        "pricing": {
          "inputPerMillionUSD": 0,
          "outputPerMillionUSD": 0
        }
      }
    ]
  }
}
```

The metadata values above are illustrative; verify the current model ID, context window, supported features and pricing with the provider before enabling those flags. Capability flags omitted or set to false are treated as unsupported. GrokBot refuses model calls that require tools or images when the selected model has not explicitly declared those capabilities.

Select the default model with `GROKBOT_DEFAULT_MODEL=provider/model-id`. An individual agent can override it through the authenticated `PUT /agents/{agentId}/model` endpoint or the existing agent configuration. Provider model selections are validated against the configured model catalogue.

Optional failover models can be set with a comma-separated `GROKBOT_FALLBACK_MODELS`. Failover is attempted only for transient network, timeout, HTTP 429 or HTTP 5xx failures. A fallback must meet the current request's tool and vision requirements. Invalid requests and other permanent 4xx responses are not retried. The router does not claim that a model supports a capability merely because its provider supports that feature for some other model.

## Protocols and telemetry

OpenAI, Google, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama use the OpenAI-compatible Chat Completions mapping. Anthropic uses the Messages API. Both protocol paths map assistant text, tool calls, tool outputs and streaming events to the GrokBot runtime format.

Provider-list and health endpoints are authenticated by the runtime host:
- `GET /providers`
- `POST /providers/{providerId}/health`
- `GET /agents/{agentId}/model`
- `PUT /agents/{agentId}/model` with a JSON body containing only `model`

Provider-list output includes configured status and model capability metadata, never API-key values. Token usage is persisted with task events when a provider returns usage information. Estimated cost is only calculated when both per-million input and output prices are explicitly configured.

## Validation status

The repository includes protocol tests using stub HTTP responses. These verify request mapping, output conversion, capability enforcement, streaming, retries, fallback policy and secret redaction. They do not verify real provider credentials, real billing, live model availability or vendor-side feature behavior. The full project CI must pass before this provider milestone is considered accepted.
