// SPDX-License-Identifier: MIT
/**
 * @weaveintel/connect/runner — the generic operation runner (FRAMEWORK 5.3).
 */
export { OPERATION_EFFECTS, operationKind, type OperationEffect } from './spec.js'
export { BODY_FORMATS, ENCODINGS, IDEMPOTENCY_STYLES, METHODS, PAGING_STYLES, QUERY_DIALECTS, QUERY_OPERATORS, RESPONSE_FORMATS, type BodyFormat, type Encoding, type QueryClause, type QueryDialect, type ResponseFormat, type DeclaredOutput, type IdempotencyStyle, type MappingFrom, type Method, type OperationSpec, type OutcomeRule, type PagingSpec, type PersonScope, type PagingStyle, type RequestMapping, type ResponseMapping } from './spec.js'
export { TRANSFORMS, TRANSFORM_CONTRACT_VERSION, applyMappingTransform, applyTransform, isTransform, type ChoiceMaps, type Transform } from './transforms.js'
export { DATE_ORDERS, NUMBER_STYLES, dateText, readBoolean, readDate, readNumber, type DateOrder, type NumberStyle, type ReadDate } from './readers.js'
export { getAt, setAt } from './paths.js'
export { buildRequest, deriveIdempotencyKey, isFileRef, safeToRepeat, type BuildResult } from './build.js'
export { decodeValue, encodeValue } from './encodings.js'
export { checkClause, clauseTakesNoValue, joinClauses, writeClause } from './query.js'
export { FILTER_LANGUAGES, applyAccessDefinition, checkAccessDefinition, narrowOutputs, passesResultCheck, personValue, placeholderOf, type AccessCondition, type AccessDefinition, type AccessFilter, type AppliedAccess, type BoundResultCheck, type FilterLanguage, type ResultCondition } from './access.js'
export { rateHeaders, runOperation, sentenceFor, type RunInput, type RunResult } from './run.js'
