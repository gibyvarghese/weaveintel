// SPDX-License-Identifier: MIT
export {
  weaveOpenAIModel,
  weaveOpenAIEmbeddingModel,
  weaveOpenAIConfig,
  weaveOpenAI,
  weaveOpenAIEmbedding,
  toOpenAIChatPart,
  type OpenAIProviderOptions,
} from './openai.js';

// Model rows (capabilities, reasoning style, the agent part) as a profile
export { openaiCapabilityProfile } from './openai-models.js';

// A chat Model over the Responses API that keeps encrypted reasoning between tool steps
export { weaveOpenAIResponsesChatModel, buildResponsesInput } from './openai-responses-chat.js';

// Responses API (agentic loop with built-in tools)
export {
  weaveOpenAIResponseModel,
  weaveOpenAIResponses,
} from './openai-responses.js';

// Image generation & editing
export {
  weaveOpenAIImageModel,
  weaveOpenAIImage,
  buildImageGenerationBody,
  isGptImageModel,
} from './openai-images.js';

// Audio — TTS & STT
export {
  weaveOpenAIAudioModel,
  weaveOpenAIAudio,
} from './openai-audio.js';

// Managed vector stores
export {
  weaveOpenAIVectorStoreClient,
  weaveOpenAIVectorStore,
} from './openai-vectorstores.js';

// File storage
export {
  weaveOpenAIFileStorage,
  weaveOpenAIFiles,
} from './openai-files.js';

// Content moderation
export {
  weaveOpenAIModerationModel,
  weaveOpenAIModeration,
} from './openai-moderation.js';

// Fine-tuning
export {
  weaveOpenAIFineTuningProvider,
  weaveOpenAIFineTuning,
} from './openai-finetuning.js';
export { toStrictSchema, dropAddedNulls, readStrictAnswer } from './openai-strict.js';
