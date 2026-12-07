# DeepSeek Harness: NVIDIA hosted free endpoint

The bridge can route explicitly opted-in strongest DSH tasks to NVIDIA's hosted API Catalog endpoint at `https://integrate.api.nvidia.com/v1`. This is a development and evaluation integration; it does not make a production or availability guarantee. See [Nemotron 3 Ultra](https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b), [Nemotron 3.5 Super](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b), [NVIDIA's hosted-endpoint guidance](https://docs.nvidia.com/aiq-blueprint/2.2.0/customization/swapping-models.html), and [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing/).

## Model choice

| Role | Model | Catalog evidence | Expected tradeoff |
| --- | --- | --- | --- |
| Strongest primary | `nvidia/nemotron-3-ultra-550b-a55b` | NVIDIA currently lists a free endpoint, 561B parameters, 1M context, coding and tool calling. | Largest candidate here; likely the slower/heavier option, but no latency benchmark was run. |
| Free NIM model fallback | `nvidia/nemotron-3.5-super-vl-120b-a12b` | NVIDIA currently lists a free endpoint, 124B parameters, 262K context, coding, tool calling, and structured output. | Smaller and expected to be lighter; hosted latency is not measured and can vary with shared load. |
| Optional quota fallback | `google/gemini-3-flash-preview` | Google's current pricing page lists a free Standard tier for this model. | Requires a separate explicit opt-in and a Google project whose billing configuration keeps this use free. |

The catalog/playground is dynamic. Recheck the model page and account's endpoint status before enabling this route. NVIDIA's AI-Q documentation warns that hosted endpoints can be busy and return HTTP 429 or 503; the client cannot infer whether a 429 is temporary throttling or exhausted allowance. Therefore the bridge stops on NIM 402/403/429 or credit/billing-limit responses by default. The second NIM model is used for other retryable endpoint errors. Only `DSH_NVIDIA_NIM_FREE_FALLBACK=google` opts into Gemini on a NIM account-limit response. Do not set it for a Google project that can silently transition to paid usage.

This path uses the DSH custom OpenAI-compatible provider. DSH's [provider guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md) documents the profile format and `retryPolicy`. Add or merge this provider entry into the active profile's `$DSH_HOME/profiles/headless/cordis.patch.yml`; preserve existing provider and profile settings. The zero-retry policy lets the bridge observe one provider response and decide whether to stop or use the explicit free fallback:

```yaml
- id: llm-pi-ai
  config:
    providers:
      nvidia-nim:
        apiKeyEnv: NVIDIA_NIM_API_KEY
        api: openai-completions
        baseURL: https://integrate.api.nvidia.com/v1
        retryPolicy:
          mode: normal
          maxRetries: 0
        models:
          - id: nvidia/nemotron-3-ultra-550b-a55b
            contextWindow: 1000000
            maxTokens: 16384
          - id: nvidia/nemotron-3.5-super-vl-120b-a12b
            maxTokens: 16384
```

## Secure opt-in

1. Confirm the NVIDIA Build model page shows **Free Endpoint: Available** for your account and review the account's current limits/credits. The API key is not evidence of remaining free access or disabled billing.
2. Keep `NVIDIA_NIM_API_KEY` in the existing DPAPI-backed secret store. Do not put it in this profile file, a command line, a log, or this repository.
3. In the process environment of the bridge/daemon that invokes DSH, set `DSH_NVIDIA_NIM_FREE_ENDPOINT=1`. The bridge forwards the NVIDIA key to DSH only when this flag and the key are both present. If either is missing, the NIM route is not selected and the key is withheld from the DSH child.
4. Leave `DSH_NVIDIA_NIM_FREE_FALLBACK` unset to fail closed on NIM account limits. If you have verified that your Google AI Studio key remains on the free tier with no paid transition, you may explicitly set `DSH_NVIDIA_NIM_FREE_FALLBACK=google`; the fallback model must also be configured with `GEMINI_API_KEY`.
5. Use only prompts approved for a hosted provider. This integration sends the selected DSH task to NVIDIA (or, only with the separate Google fallback opt-in, to Google). This patch's tests used a mock runner and sent no prompts to either service.

The code does not probe endpoints, create API keys, enable billing, or change the user's DSH profile. Live tool-call compatibility, latency, current account credits/rate limits, and any account-specific free-tier behavior remain unverified until the owner tests an inert synthetic coding prompt with their own opted-in account.
