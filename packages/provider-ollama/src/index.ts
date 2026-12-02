// SPDX-License-Identifier: MIT
/**
 * @weaveintel/provider-ollama — Local LLMs via Ollama for weaveIntel.
 *
 * Auto-registers the `ollama` provider on import. Default base URL is
 * `http://localhost:11434`; override via `OLLAMA_BASE_URL` or per-instance.
 */

export {
  weaveOllamaModel,
  weaveOllamaEmbeddingModel,
  weaveOllamaConfig,
  weaveOllama,
  weaveOllamaEmbedding,
  ollamaCapabilityProfile,
  ollamaThink,
  OLLAMA_MODEL_METADATA,
  type OllamaModelMetadata,
  type OllamaProviderOptions,
} from './ollama.js';

export { ollamaFetch, assertHttpsOrLoopback, type OllamaFetchOptions } from './_fetch.js';
